/** Drives the built page in a real browser with a stand-in for the IDE's bridge.
 *  node test.mjs [webkit|chromium] [screenshot folder] */
import assert from "node:assert/strict";
import * as playwright from "playwright-core";

const engine = process.argv[2] ?? "webkit";
const shots = process.argv[3];
const browser = await playwright[engine].launch({ executablePath: process.env.BROWSER_PATH });
const page = await browser.newPage({ viewport: { width: 1300, height: 800 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.addInitScript(() => {
  window.sent = [];
  window.openidea = { tab: { get: async () => ({ params: JSON.stringify({ path: "/project/a.ts" }) }) }, postMessage: (m) => sent.push(JSON.parse(m)), onMessage: (fn) => (window.reply = (m) => fn(JSON.stringify(m))) };
  const vars = { bg: "#1f1f1f", fg: "#cccccc", "fg-strong": "#fff", "fg-muted": "#9d9d9d", border: "#2b2b2b", accent: "#0078d4",
    "fg-on-accent": "#fff", warning: "#cca700", success: "#2ea043", link: "#4daafc", "bg-hover": "#2a2d2e", "bg-elevated": "#252526" };
  const apply = () => { for (const [k, v] of Object.entries(vars)) document.documentElement.style.setProperty(`--openidea-${k}`, v); };
  document.documentElement ? apply() : addEventListener("DOMContentLoaded", apply);
});
await page.goto(new URL("../web/index.html", import.meta.url).href);

const text = (t) => ({ kind: "text", text: t });
const conflict = (current, incoming, base = null) => ({ kind: "conflict", current, incoming, base, currentLabel: "HEAD", incomingLabel: "feature" });
/** What the plugin sends when the merge editor is opened on this tab. */
const push = (segments, version, name = "a.ts") => page.evaluate((m) => reply(m), { op: "load", name, version, segments });
/** Loads a file as the answer to Reload, which replaces whatever is there. */
const load = async (segments, name, version = "7") => {
  await page.evaluate(() => document.getElementById("reload").click());
  if (await page.locator("#banner-action", { hasText: "Reload" }).isVisible()) await page.click("#banner-action");
  await push(segments, version, name);
};
const shown = () => page.locator("#result .cm-line").evaluateAll((lines) => lines.map((l) => (l.querySelector(".cm-merge-hint") ? "(hint)" : l.textContent)));
const line = (t) => page.locator("#result .cm-line", { hasText: t });
const hint = () => page.locator("#result .cm-merge-hint").first().locator("xpath=..");
const accept = (pane, n) => page.locator(`#${pane} .cm-merge-actions`).nth(n).locator("input");
const button = (pane, n, name) => page.locator(`#${pane} .cm-merge-actions`).nth(n).getByRole("button", { name });
const status = () => page.locator("#status").textContent();
const undo = async () => { await page.locator("#result .cm-content").focus(); await page.keyboard.press("ControlOrMeta+z"); };
/** Completes the merge (twice when conflicts are open) and returns the text sent to the plugin. */
const complete = async () => {
  await page.evaluate(() => { sent.length = 0; document.getElementById("complete").disabled = false; });
  await page.click("#complete");
  if (await page.locator("#banner.show #banner-action").isVisible()) await page.click("#banner-action");
  const m = await page.evaluate(() => sent.find((s) => s.op === "complete"));
  assert.equal(m.version, "7");
  return m.text;
};
let passed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; } catch (e) { console.error(`FAIL ${name}\n  ${e.message}`); process.exitCode = 1; }
};

const HEAD = "import { x } from \"y\";\n\n/** Adds. */\nexport class A {\n";
const MINE = "  readonly limit = 20;\n  add(a: number): number { return a + 1; }\n";
const THEIRS = "  readonly limit = 50; // more\n";
const MID = "}\n\nconst done = true;\n";
const FILE = [text(HEAD), conflict(MINE, THEIRS, "  limit = 10;\n"), text(MID), conflict("", "export default A;\n", ""), text("// end\n")];

await test("asks for the file", async () => assert.deepEqual(await page.evaluate(() => sent[0]), { path: "/project/a.ts", op: "ready" }));

await test("panes are highlighted editors with line numbers in the IDE's font", async () => {
  await load(FILE);
  for (const pane of ["incoming", "current", "result"]) {
    const color = await page.locator(`#${pane} .cm-line span`, { hasText: /^import$/ }).evaluate((e) => getComputedStyle(e).color);
    assert.equal(color, "rgb(86, 156, 214)", pane);
    assert.ok(await page.locator(`#${pane} .cm-lineNumbers`).isVisible());
  }
  assert.ok(await page.evaluate(async () => { await document.fonts.ready; return document.fonts.check('13px "JetBrains Mono"') && [...document.fonts].some((f) => f.status === "loaded"); }));
  assert.equal(await status(), "2 conflicts remaining");
});

await test("line numbers sit on their lines", async () => {
  await page.waitForTimeout(100);
  const off = await page.evaluate(() => ["incoming", "current", "result"].map((id) => {
    const numbers = [...document.querySelectorAll(`#${id} .cm-lineNumbers .cm-gutterElement`)].filter((e) => getComputedStyle(e).visibility !== "hidden");
    return Math.max(...[...document.querySelectorAll(`#${id} .cm-line`)].map((l, i) => Math.abs(l.getBoundingClientRect().top - numbers[i].getBoundingClientRect().top)));
  }));
  assert.ok(Math.max(...off) < 1, String(off));
});

await test("undecided conflicts keep their base", async () => assert.equal(await complete(), `${HEAD}  limit = 10;\n${MID}// end\n`));

await test("accept, combine in both orders, ignore, reset", async () => {
  await load(FILE);
  await accept("incoming", 0).check();
  assert.equal(await status(), "1 conflict remaining");
  await accept("current", 0).check();
  await accept("incoming", 1).check();
  assert.equal(await status(), "All 2 conflicts handled");
  assert.equal(await complete(), HEAD + THEIRS + MINE + MID + "export default A;\n// end\n");
  await button("current", 0, "Accept Combination (Current First)").click();
  assert.equal(await complete(), HEAD + MINE + THEIRS + MID + "export default A;\n// end\n");
  await accept("current", 0).uncheck();
  assert.equal(await complete(), HEAD + THEIRS + MID + "export default A;\n// end\n");
  await page.locator("#result .cm-merge-label button").first().click();
  assert.equal(await status(), "1 conflict remaining");
  await button("incoming", 0, "Ignore").click();
  assert.equal(await status(), "All 2 conflicts handled");
  assert.equal(await complete(), `${HEAD}  limit = 10;\n${MID}export default A;\n// end\n`);
});

await test("accepting an empty side leaves no blank line", async () => {
  await load(FILE);
  await accept("current", 1).check();
  await accept("current", 0).check();
  assert.equal(await complete(), HEAD + MINE + MID + "// end\n");
});

await test("undo and redo cover choices and typing", async () => {
  await load(FILE);
  await accept("incoming", 0).check();
  await undo();
  assert.equal(await status(), "2 conflicts remaining");
  assert.equal(await accept("incoming", 0).isChecked(), false);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  assert.equal(await accept("incoming", 0).isChecked(), true);
  assert.equal(await complete(), HEAD + THEIRS + MID + "// end\n");
});

await test("typing resolves a conflict, also one without text", async () => {
  await load(FILE);
  await page.locator("#result .cm-merge-hint").locator("xpath=..").click();
  await page.keyboard.type("export const z = 1;");
  assert.equal(await status(), "1 conflict remaining");
  assert.match(await page.locator("#result .cm-merge-label").nth(1).textContent(), /edited/);
  assert.equal(await complete(), `${HEAD}  limit = 10;\n${MID}export const z = 1;\n// end\n`);
});

await test("edits outside conflicts are kept and don't count as resolving", async () => {
  await load(FILE);
  await page.locator("#result .cm-line", { hasText: "// end" }).click();
  await page.keyboard.press("Home");
  await page.keyboard.type("// the ");
  assert.equal(await status(), "2 conflicts remaining");
  await accept("incoming", 0).check();
  assert.equal(await complete(), `${HEAD}${THEIRS}${MID}// the // end\n`);
});

await test("the input panes are read-only", async () => {
  await load(FILE);
  await page.locator("#incoming .cm-line").first().click();
  await page.keyboard.type("zzz");
  assert.equal(await page.locator("#incoming .cm-line").first().textContent(), "import { x } from \"y\";");
});

await test("conflicts next to each other, and at both ends of the file", async () => {
  await load([conflict("a\n", "b\n"), conflict("c\n", "d\n"), text("m\n"), conflict("e\n", "f\n")]);
  assert.equal(await complete(), "m\n");
  await page.click("#all-incoming");
  assert.equal(await complete(), "b\nd\nm\nf\n");
  await page.click("#all-current");
  assert.equal(await complete(), "a\nc\nm\ne\n");
  await undo();
  assert.equal(await complete(), "b\nd\nm\nf\n");
  await accept("current", 0).check();
  assert.equal(await complete(), "b\na\nd\nm\nf\n");
});

const SMALL = [text("a\n"), conflict("m\n", "t\n"), text("z\n")];

await test("typing on the line above a conflict doesn't freeze the page", async () => {
  for (const name of ["a.txt", "a.ts"]) {
    await load(SMALL, name);
    await line(/^a$/).click();
    await page.keyboard.press("End");
    // A frozen page never answers, so a plain await would hang the whole run.
    const typed = await Promise.race([page.keyboard.type("bc").then(() => true), new Promise((r) => setTimeout(() => r(false), 5000))]);
    if (!typed) { console.error("FAIL typing above a conflict froze the page"); process.exit(1); }
    assert.equal(await complete(), "abc\nz\n");
  }
});

await test("deleting the newline before an empty conflict never joins lines out of sight", async () => {
  const joins = [
    async () => { await hint().click(); await page.keyboard.press("Backspace"); },
    async () => { await line(/^a$/).click(); await page.keyboard.press("End"); await page.keyboard.press("Delete"); },
  ];
  for (const join of joins) {
    await load(SMALL);
    await join();
    assert.deepEqual(await shown(), ["a", "z", ""]);
    assert.equal(await complete(), "a\nz\n");
    await accept("incoming", 0).check();
    assert.equal(await complete(), "a\nt\nz\n");
    await accept("incoming", 0).uncheck();
    assert.equal(await complete(), "a\nz\n");
  }
  await load([text("a\n"), conflict("m\n", "t\n"), conflict("n\n", "u\n")]);
  await hint().click();
  await page.keyboard.press("Backspace");
  await page.click("#all-incoming");
  assert.equal(await complete(), "a\nt\nu\n");
});

await test("opening the merge editor again keeps the work on the tab", async () => {
  await load(SMALL);
  await page.click("#all-incoming");
  await push(SMALL, "7");
  assert.equal(await page.locator("#banner.show").count(), 0);
  assert.equal(await complete(), "a\nt\nz\n");
  await push([text("new\n"), ...SMALL], "8");
  assert.match(await page.locator("#banner.show #banner-text").textContent(), /changed/);
  assert.deepEqual(await shown(), ["a", "t", "z", ""]);
  await page.click("#banner-action");
  await push([text("new\n"), ...SMALL], "8");
  assert.deepEqual(await shown(), ["new", "a", "(hint)", "z", ""]);
  // Without work there is nothing to lose.
  await push(SMALL, "9");
  assert.deepEqual(await shown(), ["a", "(hint)", "z", ""]);
});

await test("Reload asks before it discards work, and Reset Result can be undone", async () => {
  await load(SMALL);
  await page.click("#all-incoming");
  await page.evaluate(() => { sent.length = 0; document.getElementById("reload").click(); });
  assert.match(await page.locator("#banner.show #banner-text").textContent(), /discards/);
  assert.equal(await page.evaluate(() => sent.length), 0);
  await page.click("#banner-close");
  await page.evaluate(() => document.getElementById("reset").click());
  assert.equal(await status(), "1 conflict remaining");
  assert.deepEqual(await shown(), ["a", "(hint)", "z", ""]);
  await undo();
  assert.equal(await status(), "All 1 conflict handled");
  assert.equal(await complete(), "a\nt\nz\n");
});

await test("Complete Merge warns about conflict markers left in the result", async () => {
  await load([...SMALL, text("Title\n=======\n<<<<<<< HEAD\nx\n")]);
  await page.click("#all-incoming");
  await page.evaluate(() => (sent.length = 0));
  await page.click("#complete");
  assert.match(await page.locator("#banner.show #banner-text").textContent(), /conflict marker on line 6\./);
  assert.equal(await page.evaluate(() => sent.length), 0);
  await line(/^<<<<<<< HEAD$/).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Shift+Home");
  await page.keyboard.press("Backspace");
  assert.equal(await page.locator("#banner.show").count(), 0);
  await page.click("#complete");
  assert.equal(await page.evaluate(() => sent[0]?.text), "a\nt\nz\nTitle\n=======\n\nx\n");
});

await test("conflicts line up across the panes, Base included", async () => {
  await load(FILE);
  const tops = (panes) => page.evaluate((ids) => ids.map((id) =>
    [...document.querySelectorAll(`#${id} .cm-line`)].filter((l) => /^(const done|\/\/ end)/.test(l.textContent)).map((l) => Math.round(l.getBoundingClientRect().top))), panes);
  const [a, b] = await tops(["incoming", "current"]);
  assert.equal(a.length, 2);
  assert.deepEqual(a, b);
  await page.waitForTimeout(100);
  if (shots) await page.screenshot({ path: `${shots}/${engine}-dark.png` });
  await page.click("#menu-button");
  await page.evaluate(() => document.getElementById("toggle-base").click());
  const [c, d, e] = await tops(["incoming", "current", "base"]);
  assert.deepEqual([c, c], [d, e]);
  if (shots) {
    await page.click("#title");
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; for (const [k, v] of [["bg", "#fff"], ["fg", "#3b3b3b"], ["fg-strong", "#000"], ["bg-elevated", "#f8f8f8"], ["border", "#e5e5e5"]]) document.documentElement.style.setProperty(`--openidea-${k}`, v); });
    await accept("incoming", 0).check();
    await page.screenshot({ path: `${shots}/${engine}-light-base.png` });
    await page.evaluate(() => delete document.documentElement.dataset.theme);
  }
  await page.evaluate(() => document.getElementById("toggle-base").click());
});

await test("an 80,000-line file stays light, scrolls together and steps to a conflict", async () => {
  const block = (i) => `  /api/practice/item-${i}:\n    get:\n      summary: "Item ${i}"\n      required: true\n`;
  const run = (n, k) => text(Array.from({ length: n }, (_, i) => block(k * 10_000 + i)).join(""));
  const segments = [text("paths:\n")];
  for (let k = 0; k < 39; k++) segments.push(run(510, k), conflict(block("mine"), block("theirs") + "    put: {}\n"));
  const start = Date.now();
  await load(segments, "openapi.yaml");
  await page.locator("#result .cm-line").first().waitFor();
  const ms = Date.now() - start;
  const elements = await page.evaluate(() => document.querySelectorAll("*").length);
  assert.ok(elements < 3000, `${elements} elements`);
  assert.ok(ms < 3000, `${ms} ms`);
  for (let i = 0; i < 20; i++) await page.click("#next");
  await page.waitForTimeout(300);
  const scroll = await page.evaluate(() => ["incoming", "current"].map((id) => document.querySelector(`#${id} .cm-scroller`).scrollTop));
  assert.ok(scroll[0] > 100_000 && Math.abs(scroll[0] - scroll[1]) <= 1, String(scroll));
  assert.ok(await page.locator("#incoming .cm-merge-line", { hasText: "item-theirs" }).first().isVisible());
  assert.ok(await page.locator("#result .cm-merge-hint").first().isVisible());
  console.log(`  80k lines: ${ms} ms to load, ${elements} elements in the page`);
});

await test("marks the words that differ between the sides", async () => {
  const marked = (pane) => page.locator(`#${pane} .cm-merge-word`).evaluateAll((all) => all.map((e) => e.textContent).join("|"));
  await load([conflict("const limit = 20;\nsend(a, b);\n", "const limit = 50;\nsend(a, b, c);\n"), text("z\n")]);
  assert.equal(await marked("current"), "2");
  assert.equal(await marked("incoming"), "5|, c");
  assert.equal(await page.locator("#result .cm-merge-word").count(), 0);
  // Sides with nothing in common stay plain.
  await load([conflict("alpha beta\n", "12345 67890\n"), text("z\n")]);
  assert.equal(await marked("incoming"), "");
});

await test("notes who last changed the line that is clicked", async () => {
  const now = Math.floor(Date.now() / 1000);
  const note = async (pane) => {
    await page.waitForTimeout(50); // the editor reports a lost focus a little later
    return page.locator(`#${pane} .cm-merge-blame`).evaluateAll((all) => all.map((e) => `${e.closest(".cm-line").firstChild.textContent}| ${e.textContent}`));
  };
  const click = (pane, t) => page.locator(`#${pane} .cm-line`, { hasText: t }).first().click();
  await load([text("top\n"), conflict("mine\n", "theirs\n", "old\n"), text("end\n")], "a.txt");
  await page.evaluate(() => (sent.length = 0));
  await click("current", /^mine$/);
  await click("current", /^top$/);
  assert.deepEqual(await page.evaluate(() => sent.map((m) => m.op)), ["blame"], "asked for once, at the first click");
  const reply = (version) => page.evaluate((m) => reply(m), {
    op: "blame", version, lines: [0, null, 1, null, null, null, 0, null, 2],
    commits: [{ author: "Priya", date: now - 3 * 86_400 - 60, title: "feature: raise limit" }, { author: "Sam", date: now - 20, title: "t".repeat(80) }, { author: "Ana", date: now - 800 * 86_400, title: "" }],
  });
  await reply("other");
  assert.deepEqual(await note("current"), []);
  await reply("7");
  assert.deepEqual(await note("current"), ["top| Priya, 3 days ago • feature: raise limit"]);
  await click("current", /^mine$/);
  assert.deepEqual(await note("current"), [`mine| Sam, just now • ${"t".repeat(49)}…`]);
  // One note, in the pane with the focus.
  await click("incoming", /^end$/);
  assert.deepEqual(await note("current"), []);
  assert.deepEqual(await note("incoming"), ["end| Ana, 2 years ago"]);
  // HEAD's blame says nothing about the other side, even where a line matched.
  await click("incoming", /^theirs$/);
  assert.deepEqual(await note("incoming"), []);
  await page.locator("#result .cm-content").focus();
  assert.deepEqual(await note("incoming"), []);
});

await test("opens at the first conflict", async () => {
  await load([text("line\n".repeat(3000)), conflict("m\n", "t\n"), text("line\n".repeat(3000)), conflict("n\n", "u\n")]);
  await page.waitForTimeout(200);
  for (const pane of ["incoming", "current", "result"]) assert.ok(await page.locator(`#${pane} .cm-merge-line`).first().isVisible(), pane);
  assert.equal(await page.evaluate(() => document.querySelector("#result .cm-activeLineGutter")?.textContent), "");
  await page.click("#next");
  await page.waitForTimeout(200);
  assert.ok(await page.locator("#incoming .cm-line", { hasText: /^u$/ }).isVisible());
});

await test("remembers the layout", async () => {
  const other = await browser.newPage();
  await other.addInitScript(() => {
    window.sent = [];
    window.openidea = { tab: { get: async () => ({ params: "{}" }) }, postMessage: (m) => sent.push(JSON.parse(m)), onMessage: (fn) => (window.reply = (m) => fn(JSON.stringify(m))) };
  });
  await other.goto(page.url());
  await other.evaluate((m) => reply(m), { op: "load", name: "a.ts", version: "1", segments: FILE, layout: { columns: true, base: true } });
  assert.equal(await other.evaluate(() => document.body.className), "columns with-base");
  await other.evaluate(() => { document.getElementById("layout").click(); document.getElementById("toggle-base").click(); });
  assert.equal(await other.evaluate(() => document.body.className), "mixed");
  assert.deepEqual(await other.evaluate(() => sent.filter((m) => m.op === "layout").map((m) => [m.columns, m.base])), [[false, true], [false, false]]);
  // A file without a base hides the pane, but doesn't change what is remembered.
  await other.evaluate(() => { document.getElementById("toggle-base").click(); sent.length = 0; reply({ op: "load", name: "a.ts", version: "2", segments: [{ kind: "conflict", current: "a\n", incoming: "b\n", base: null }] }); });
  assert.equal(await other.evaluate(() => sent.some((m) => m.op === "layout")), false);
  await other.close();
});

await test("every control can be reached in a narrow window", async () => {
  await load(FILE);
  await page.evaluate(() => document.body.classList.contains("with-base") || document.getElementById("toggle-base").click());
  for (const width of [1300, 760, 600, 420]) {
    await page.setViewportSize({ width, height: 700 });
    await page.waitForTimeout(60);
    const out = await page.evaluate(() => {
      const missing = [];
      for (const e of document.querySelectorAll("header .toolbar > button, #menu-button, #incoming .cm-merge-actions :is(input, button)")) {
        if (e.closest(".cm-merge-actions")) e.scrollIntoView({ block: "nearest", inline: "nearest" });
        const r = e.getBoundingClientRect();
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        if (!e.contains(hit)) missing.push(`${e.id || e.textContent || e.type} at ${r.x | 0},${r.y | 0} ${r.width | 0}x${r.height | 0} hit ${hit?.outerHTML.slice(0, 90)}`);
      }
      return { missing, wide: document.documentElement.scrollWidth - innerWidth };
    });
    assert.deepEqual(out, { missing: [], wide: 0 }, `${width}px`);
    if (shots) await page.screenshot({ path: `${shots}/${engine}-${width}.png` });
  }
  await page.setViewportSize({ width: 1300, height: 800 });
  await page.evaluate(() => document.getElementById("toggle-base").click());
});

await test("the controls stay beside the line numbers when a pane is scrolled sideways", async () => {
  await load([text(`${"wide ".repeat(100)}\n`), conflict("m\n", "t\n")]);
  const gap = () => page.evaluate(() => {
    const [row, gutter] = ["#incoming .cm-merge-actions", "#incoming .cm-gutters"].map((s) => document.querySelector(s).getBoundingClientRect());
    return Math.round(row.left - gutter.right);
  });
  await page.waitForTimeout(200); // it goes to the first conflict in the next frame
  assert.equal(await gap(), 0);
  await page.evaluate(() => { document.querySelector("#incoming .cm-scroller").scrollLeft = 300; });
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => document.querySelector("#incoming .cm-scroller").scrollLeft), 300);
  assert.equal(await gap(), 0);
});

await test("the keyboard focus stays on the control that was used", async () => {
  const focused = () => page.evaluate(() => { const e = document.activeElement; return `${e.closest(".pane-body")?.id}:${e.type ?? e.className}`; });
  await load(FILE);
  await accept("incoming", 0).focus();
  await page.keyboard.press("Space");
  assert.equal(await focused(), "incoming:checkbox");
  assert.equal(await accept("incoming", 0).isChecked(), true);
  await page.keyboard.press("Space");
  assert.equal(await accept("incoming", 0).isChecked(), false);
  await accept("current", 0).focus();
  await page.keyboard.press("Space");
  await page.locator("#result .cm-merge-label button").first().focus();
  await page.keyboard.press("Enter");
  assert.match(await focused(), /^result:cm-content/);
  assert.equal(await status(), "2 conflicts remaining");
});

await test("Escape closes the menu", async () => {
  await page.locator("#menu-button").focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.getAttribute("#menu-button", "aria-expanded"), "true");
  await page.locator("#reset").focus();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#menu.open").count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement.id), "menu-button");
});

await test("no errors on the page", async () => assert.deepEqual(errors, []));
console.log(`${engine}: ${passed} passed`);
await browser.close();
