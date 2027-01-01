/** The merge editor page: Incoming, Base and Current read-only, the Result editable. Talks to
 *  src/merge_editor.rs through openidea.postMessage / onMessage. */
import { EditorState, Prec } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { history, historyKeymap, indentWithTab, undoDepth } from "@codemirror/commands";
import { indentOnInput } from "@codemirror/language";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { byPane, describe, note, setNote } from "./blame.js";
import { editorBase, indentOf } from "./setup.js";
import { choices, initial, lineNumbering, merged, rangeHistory, ranges, startOver, states } from "./result.js";
import { setSides, sideView, versionOf } from "./sides.js";

const $ = (id) => document.getElementById(id);
/** The file's path goes with every message: the tab's key can't hold a long one. */
let path;
const send = (message) => openidea.postMessage(JSON.stringify({ path, ...message }));

/** The file as loaded: { name, version, segments }. */
let file = null;
let conflicts = [];
let blame = null; // { commits, incoming, current }, empty until it comes; asked for at the first click
let asked = true; // this page asked for the next load, so it may replace the work done here
let focused = -1; // the conflict the navigation is on
let confirmed = false; // the warning about completing has been shown
let layout = { columns: false, base: false }; // the user's, kept by the plugin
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
      reset.onclick = () => { choose(conflicts[this.number], [], false); result.focus(); };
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
  if (!file && message.layout) {
    layout = message.layout;
    showColumns(layout.columns);
  }
  let number = 0;
  file = {
    name: message.name,
    version: message.version,
    segments: message.segments.map((s) => (s.kind === "text" ? s : { ...s, number: number++ })),
  };
  conflicts = file.segments.filter((s) => s.kind === "conflict");
  focused = -1;
  blame = null;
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
  showBase(base && layout.base);
  render();
  go(1);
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
    parent: $(side), side, file, conflicts, indent, choose, extra: side === "base" ? navigation : [navigation, note, EditorView.updateListener.of((u) => { if (u.selectionSet || u.focusChanged) showBlame(side); })],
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

/** Notes who last changed the line the cursor is on, in the pane that has the focus. */
function showBlame(side) {
  const { view } = sides[side];
  if (view.hasFocus && !blame) {
    blame = {};
    send({ op: "blame" });
  }
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const commit = view.hasFocus ? blame.commits?.[blame[side][line.number - 1]] : undefined;
  view.dispatch({ effects: setNote.of(commit ? { at: line.to, text: describe(commit) } : null) });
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
  if (confirmed) hideBanner();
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

function setLayout(change) {
  layout = { ...layout, ...change };
  send({ op: "layout", ...layout });
}

function toggleBase() {
  showBase(!withBase());
  setLayout({ base: withBase() });
  if (withBase() && !sides.base) addSide("base");
  drawSides();
  const { scrollTop, scrollLeft } = sides.incoming.view.scrollDOM;
  requestAnimationFrame(() => sides.base?.view.scrollDOM.scrollTo(scrollLeft, scrollTop));
}

function toggleLayout() {
  setLayout({ columns: !layout.columns });
  showColumns(layout.columns);
}

function showColumns(columns) {
  document.body.classList.toggle("columns", columns);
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

/** A marker line in the result: of a block the parser couldn't read, or typed or pasted in.
 *  `=======` alone isn't one, as it also underlines headings. */
const MARKER = /^(?:<{7}|>{7}|\|{7})(?: |$)/m;

function complete() {
  if (!file) return;
  const text = merged(result.state, conflicts);
  const warnings = [];
  const open = current.filter((s) => !s.handled).length;
  if (open > 0) warnings.push(`${open} conflict${open > 1 ? "s are" : " is"} unhandled and will ${hasBase() ? "keep their base text" : "be left out of the file"}.`);
  const marker = MARKER.exec(text);
  if (marker) warnings.push(`The result still has a conflict marker on line ${text.slice(0, marker.index).split("\n").length}.`);
  if (warnings.length && !confirmed) {
    showBanner("warn", warnings.join(" "), "Complete Anyway", complete);
    confirmed = true;
    return;
  }
  confirmed = false;
  $("complete").disabled = true;
  send({ op: "complete", version: file.version, text });
}

// --- loading again -------------------------------------------------------------------

const edited = () => result !== null && undoDepth(result.state) > 0;

function reload() {
  asked = true;
  send({ op: "ready" });
}

/** Takes a file from the plugin. One this page didn't ask for (the merge editor was opened
 *  again on this tab) never replaces choices and edits. */
function receive(message) {
  const same = file?.version === message.version;
  if (asked || (!same && !edited())) load(message);
  else if (!same) showBanner("warn", "The file changed since it was loaded here. Reloading discards your choices and edits.", "Reload", reload);
  asked = false;
}

function showBanner(kind, text, action, onAction) {
  confirmed = false;
  $("banner").className = `banner show ${kind}`;
  $("banner-text").textContent = text;
  const button = $("banner-action");
  button.hidden = !action;
  button.textContent = action || "";
  button.onclick = onAction || null;
}
function hideBanner() { confirmed = false; $("banner").className = "banner"; }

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
const openMenu = (on) => {
  menu.classList.toggle("open", on);
  $("menu-button").setAttribute("aria-expanded", on);
};
$("menu-button").onclick = (e) => { e.stopPropagation(); openMenu(!menu.classList.contains("open")); };
document.addEventListener("click", () => openMenu(false));
menu.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !menu.classList.contains("open")) return;
  e.preventDefault();
  openMenu(false);
  $("menu-button").focus();
});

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
$("reset").onclick = () => file && result.dispatch(startOver(result.state, file.segments));
$("reload").onclick = () => edited()
  ? showBanner("warn", "Reloading discards your choices and edits.", "Reload", reload)
  : reload();
$("open-text").onclick = () => send({ op: "openText" });
$("complete").onclick = complete;
$("banner-close").onclick = hideBanner;

openidea.onMessage((raw) => {
  const message = JSON.parse(raw);
  if (message.op === "load") {
    $("complete").disabled = false;
    receive(message);
  } else if (message.op === "blame") {
    // For another text, or none was asked for since the file was loaded again: the lines may differ.
    if (!blame || message.version !== file.version) return;
    blame = { commits: message.commits, ...byPane(file.segments, message.lines) };
    for (const side of ["incoming", "current"]) showBlame(side);
  } else if (message.op === "error") {
    asked = false;
    $("complete").disabled = false;
    showBanner("error", message.message, "Reload", reload);
  }
});
openidea.tab.get().then((tab) => {
  ({ path } = JSON.parse(tab.params));
  reload();
});
