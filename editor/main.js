/** The merge editor page: Incoming, Base and Current read-only, the Result editable. Talks to
 *  src/merge_editor.rs through openidea.postMessage / onMessage. */
import { EditorState, Prec } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { indentOnInput } from "@codemirror/language";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { editorBase, indentOf } from "./setup.js";
import { choices, initial, lineNumbering, merged, rangeHistory, ranges, states } from "./result.js";
import { setSides, sideView, versionOf } from "./sides.js";

const $ = (id) => document.getElementById(id);
const send = (message) => openidea.postMessage(JSON.stringify(message));

/** The file as loaded: { name, version, eol, segments }. */
let file = null;
let conflicts = [];
let loaded = null; // the load message, for Reset Result
let focused = -1; // the conflict the navigation is on
let confirmIncomplete = false;
let result = null; // the Result's EditorView
let sides = {}; // incoming / base / current: { view, at }; Base only once it is shown
let current = []; // the conflicts' states, as last drawn
let indent = "  ";
let flashing = 0;

const withBase = () => document.body.classList.contains("with-base");
const hasBase = () => conflicts.some((c) => c.base !== null);
const views = () => Object.values(sides).map((s) => s.view);

// --- the panes ---------------------------------------------------------------------

/** The label above a conflict in the Result. */
class Label extends WidgetType {
  constructor(number, text, handled) { super(); Object.assign(this, { number, text, handled }); }
  eq(other) { return other.number === this.number && other.text === this.text && other.handled === this.handled; }
  get estimatedHeight() { return 22; }
  toDOM() {
    const e = document.createElement("div");
    e.className = `cm-merge-label${this.handled ? "" : " unresolved"}`;
    const text = document.createElement("span");
    text.textContent = `Conflict ${this.number + 1} · ${this.text}`;
    e.append(text);
    if (this.handled) {
      const reset = document.createElement("button");
      Object.assign(reset, { className: "link", type: "button", textContent: "Reset", title: "Undo the choices and edits of this conflict" });
      reset.onclick = () => choose(conflicts[this.number], [], false);
      e.append(reset);
    }
    return e;
  }
}

/** Stands in the empty line of a conflict that leaves no text. */
class Hint extends WidgetType {
  constructor(text) { super(); this.text = text; }
  eq(other) { return other.text === this.text; }
  toDOM() {
    const e = document.createElement("span");
    e.className = "cm-merge-hint";
    e.textContent = this.text;
    return e;
  }
}

function resultDecorations(state) {
  const info = states(state, conflicts);
  const list = [];
  state.field(ranges).forEach((r, i) => {
    const s = info[i];
    const how = s.edited ? "edited" : s.order.length ? s.order.join(" + ") : s.ignored ? "ignored" : "unhandled";
    const first = state.doc.lineAt(r.from);
    list.push(Decoration.widget({ widget: new Label(i, how, s.handled), block: true, side: -1 }).range(first.from));
    if (r.to === r.from) return;
    const line = Decoration.line({ class: `cm-merge-line result${s.handled ? "" : " unresolved"}` });
    const last = state.doc.lineAt(r.to - 1).number;
    for (let n = first.number; n <= last; n++) list.push(line.range(state.doc.line(n).from));
    if (s.phantom) {
      const text = s.handled ? "(no lines)" : "Accept Incoming or Current above, or type the merged text here";
      list.push(Decoration.widget({ widget: new Hint(text), side: 1 }).range(r.from));
    }
  });
  return Decoration.set(list, true);
}

const step = (by) => () => { go(by); return true; };
const navigation = Prec.highest(keymap.of([
  { key: "Alt-ArrowDown", run: step(1) },
  { key: "Alt-ArrowUp", run: step(-1) },
]));

function load(message) {
  loaded = message;
  const texts = message.segments.flatMap((s) => [s.text, s.current, s.incoming, s.base]);
  const crlf = texts.some((t) => t?.includes("\r\n"));
  const lf = (t) => (t == null ? null : t.replace(/\r\n/g, "\n"));
  let number = 0;
  file = {
    name: message.name,
    version: message.version,
    eol: crlf ? "\r\n" : "\n",
    segments: message.segments.map((s) => s.kind === "text"
      ? { kind: "text", text: lf(s.text) }
      : { ...s, current: lf(s.current), incoming: lf(s.incoming), base: lf(s.base), number: number++ }),
  };
  conflicts = file.segments.filter((s) => s.kind === "conflict");
  focused = -1;
  confirmIncomplete = false;
  hideBanner();
  $("title").textContent = file.name;
  const first = conflicts[0];
  $("incoming-label").textContent = first?.incomingLabel ? `· ${first.incomingLabel}` : "";
  $("current-label").textContent = first?.currentLabel ? `· ${first.currentLabel}` : "";
  $("result-label").textContent = `· ${file.name}`;
  const base = hasBase();
  $("toggle-base").disabled = !base;
  $("toggle-base").title = base ? "Show the common ancestor" : "No base: the conflict markers have no ||||||| section (set merge.conflictStyle to diff3 or zdiff3)";
  for (const id of ["compare-incoming-base", "compare-current-base"]) $(id).disabled = !base;
  document.querySelectorAll(".base-only").forEach((b) => (b.hidden = !base));
  if (!base) showBase(false);
  render();
}

function render() {
  for (const view of [result, ...views()]) view?.destroy();
  for (const id of ["incoming", "base", "current", "result"]) $(id).replaceChildren();
  sides = {};
  const { doc, field } = initial(file.segments);
  indent = indentOf(doc);
  result = new EditorView({
    parent: $("result"),
    state: EditorState.create({
      doc,
      extensions: [
        navigation, field, history(), rangeHistory, editorBase(file.name, indent),
        lineNumbers({ formatNumber: lineNumbering(conflicts) }),
        highlightActiveLine(), highlightActiveLineGutter(), indentOnInput(), closeBrackets(),
        keymap.of([...closeBracketsKeymap, ...historyKeymap, indentWithTab]),
        EditorView.clipboardInputFilter.of((text) => text.replace(/\r\n?/g, "\n")),
        EditorView.decorations.compute(["doc", ranges], resultDecorations),
        EditorView.updateListener.of((u) => { if (u.docChanged || u.startState.field(ranges) !== u.state.field(ranges)) update(); }),
        EditorView.contentAttributes.of({ "aria-label": `Merged result of ${file.name}` }),
      ],
    }),
  });
  current = states(result.state, conflicts);
  for (const side of ["incoming", "current"]) addSide(side);
  if (withBase()) addSide("base");
  update();
}

function addSide(side) {
  sides[side] = sideView({
    parent: $(side), side, file, conflicts, indent, choose, extra: navigation,
    now: { states: current, base: withBase(), flash: -1 },
  });
  const from = sides[side].view.scrollDOM;
  // Scroll the input panes together; their conflicts have matching heights.
  from.addEventListener("scroll", () => {
    if (!from.offsetParent) return;
    for (const { scrollDOM: to } of views()) {
      if (to === from) continue;
      if (Math.abs(to.scrollTop - from.scrollTop) > 1) to.scrollTop = from.scrollTop;
      if (Math.abs(to.scrollLeft - from.scrollLeft) > 1) to.scrollLeft = from.scrollLeft;
    }
  });
}

function drawSides(flash = -1) {
  const effects = setSides.of({ states: current, base: withBase(), flash });
  for (const view of views()) view.dispatch({ effects });
}

/** Brings the input panes and the toolbar up to date with the Result. */
function update() {
  const next = states(result.state, conflicts);
  if (JSON.stringify(next) !== JSON.stringify(current)) {
    current = next;
    drawSides();
  }
  const open = current.filter((s) => !s.handled).length;
  const plural = (n) => (n === 1 ? "" : "s");
  const status = $("status");
  status.textContent = conflicts.length === 0 ? "No conflicts"
    : open === 0 ? `All ${conflicts.length} conflict${plural(conflicts.length)} handled`
    : `${open} conflict${plural(open)} remaining`;
  status.classList.toggle("done", open === 0);
  if (open === 0 && confirmIncomplete) { confirmIncomplete = false; hideBanner(); }
}

function choose(c, order, ignored) {
  result.dispatch(choices(result.state, conflicts, [{ number: c.number, order, ignored }]));
}

function acceptAll(side) {
  if (file) result.dispatch(choices(result.state, conflicts, conflicts.map((c) => ({ number: c.number, order: [side], ignored: false }))));
}

// --- navigation, layout, compare -----------------------------------------------------

/** Moves to the next/previous unhandled conflict (any conflict once all are handled). */
function go(by) {
  if (conflicts.length === 0) return;
  const open = conflicts.filter((c) => !current[c.number].handled);
  const pool = open.length ? open : conflicts;
  const after = pool.filter((c) => (by > 0 ? c.number > focused : c.number < focused));
  const target = after.length ? (by > 0 ? after[0] : after[after.length - 1]) : (by > 0 ? pool[0] : pool[pool.length - 1]);
  focused = target.number;
  const top = (pos) => EditorView.scrollIntoView(pos, { y: "start", yMargin: 70 });
  for (const { view, at } of Object.values(sides)) view.dispatch({ effects: top(at[focused].from) });
  const { from } = result.state.field(ranges)[focused];
  result.dispatch({ selection: { anchor: from }, effects: top(from) });
  drawSides(focused);
  clearTimeout(flashing);
  flashing = setTimeout(() => drawSides(), 900);
}

function showBase(on) {
  document.body.classList.toggle("with-base", on);
  $("toggle-base").classList.toggle("on", on);
  $("toggle-base").textContent = on ? "Hide Base" : "Show Base";
}

function toggleBase() {
  showBase(!withBase());
  if (withBase() && !sides.base) addSide("base");
  drawSides();
  const { scrollTop, scrollLeft } = sides.incoming.view.scrollDOM;
  requestAnimationFrame(() => sides.base?.view.scrollDOM.scrollTo(scrollLeft, scrollTop));
}

function toggleLayout() {
  const columns = document.body.classList.toggle("columns");
  document.body.classList.toggle("mixed", !columns);
  document.body.style.removeProperty("--result-size");
  $("layout").textContent = columns ? "Mixed Layout" : "Column Layout";
}

function compare(left, right) {
  if (!file) return;
  const label = { incoming: "Incoming", current: "Current", base: "Base" };
  send({ op: "compare", left: versionOf(file.segments, left).doc, right: versionOf(file.segments, right).doc,
         leftLabel: label[left], rightLabel: label[right], title: `${file.name}: ${label[left]} ↔ ${label[right]}` });
}

// --- completing ----------------------------------------------------------------------

function complete() {
  if (!file) return;
  const open = current.filter((s) => !s.handled).length;
  if (open > 0 && !confirmIncomplete) {
    confirmIncomplete = true;
    const keeps = hasBase() ? "keep their base text" : "be left out of the file";
    showBanner("warn", `${open} conflict${open > 1 ? "s are" : " is"} unhandled and will ${keeps}.`, "Complete Anyway", complete);
    return;
  }
  confirmIncomplete = false;
  $("complete").disabled = true;
  const text = merged(result.state, conflicts);
  send({ op: "complete", version: file.version, text: file.eol === "\n" ? text : text.replace(/\n/g, file.eol) });
}

function showBanner(kind, text, action, onAction) {
  $("banner").className = `banner show ${kind}`;
  $("banner-text").textContent = text;
  const button = $("banner-action");
  button.hidden = !action;
  button.textContent = action || "";
  button.onclick = onAction || null;
}
function hideBanner() { $("banner").className = "banner"; }

// --- wiring --------------------------------------------------------------------------

// Drag the splitter to size the result pane.
$("splitter").addEventListener("pointerdown", (down) => {
  const splitter = $("splitter");
  const main = document.querySelector("main").getBoundingClientRect();
  const columns = document.body.classList.contains("columns");
  splitter.setPointerCapture(down.pointerId);
  const move = (e) => {
    const size = columns ? main.right - e.clientX : main.bottom - e.clientY;
    const max = (columns ? main.width : main.height) - 160;
    document.body.style.setProperty("--result-size", `${Math.min(Math.max(size, 120), max)}px`);
  };
  splitter.addEventListener("pointermove", move);
  splitter.addEventListener("pointerup", () => splitter.removeEventListener("pointermove", move), { once: true });
});

window.addEventListener("keydown", (e) => {
  if (!e.defaultPrevented && e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
    e.preventDefault();
    go(e.key === "ArrowDown" ? 1 : -1);
  }
});

const menu = $("menu");
$("menu-button").onclick = (e) => { e.stopPropagation(); menu.classList.toggle("open"); };
document.addEventListener("click", () => menu.classList.remove("open"));

$("status").onclick = () => go(1);
$("prev").onclick = () => go(-1);
$("next").onclick = () => go(1);
$("all-incoming").onclick = () => acceptAll("incoming");
$("all-current").onclick = () => acceptAll("current");
$("toggle-base").onclick = toggleBase;
$("layout").onclick = toggleLayout;
$("compare-inputs").onclick = () => compare("incoming", "current");
$("compare-incoming-base").onclick = $("incoming-vs-base").onclick = () => compare("base", "incoming");
$("compare-current-base").onclick = $("current-vs-base").onclick = () => compare("base", "current");
$("reset").onclick = () => loaded && load(loaded);
$("reload").onclick = () => send({ op: "ready" });
$("open-text").onclick = () => send({ op: "openText" });
$("complete").onclick = complete;
$("banner-close").onclick = () => { confirmIncomplete = false; hideBanner(); };

openidea.onMessage((raw) => {
  const message = JSON.parse(raw);
  if (message.op === "load") {
    $("complete").disabled = false;
    load(message);
  } else if (message.op === "error") {
    $("complete").disabled = false;
    showBanner("error", message.message, "Reload", () => send({ op: "ready" }));
  }
});
send({ op: "ready" });
