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
  window.openidea = { postMessage: (m) => sent.push(JSON.parse(m)), onMessage: (fn) => (window.reply = (m) => fn(JSON.stringify(m))) };
  const vars = { bg: "#1f1f1f", fg: "#cccccc", "fg-strong": "#fff", "fg-muted": "#9d9d9d", border: "#2b2b2b", accent: "#0078d4",
    "fg-on-accent": "#fff", warning: "#cca700", success: "#2ea043", link: "#4daafc", "bg-hover": "#2a2d2e", "bg-elevated": "#252526" };
  const apply = () => { for (const [k, v] of Object.entries(vars)) document.documentElement.style.setProperty(`--openidea-${k}`, v); };
  document.documentElement ? apply() : addEventListener("DOMContentLoaded", apply);
});
await page.goto(new URL("../web/index.html", import.meta.url).href);

const text = (t) => ({ kind: "text", text: t });
const conflict = (current, incoming, base = null) => ({ kind: "conflict", current, incoming, base, currentLabel: "HEAD", incomingLabel: "feature" });
const load = (segments, name = "a.ts") => page.evaluate((m) => reply(m), { op: "load", name, version: 7, segments });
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
  assert.equal(m.version, 7);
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

await test("asks for the file", async () => assert.deepEqual(await page.evaluate(() => sent[0]), { op: "ready" }));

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

await test("CRLF files stay CRLF", async () => {
  await load([text("a\r\n"), conflict("b\r\n", "c\r\n"), text("d\r\n")]);
  await page.click("#all-incoming");
  assert.equal(await complete(), "a\r\nc\r\nd\r\n");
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

await test("no errors on the page", async () => assert.deepEqual(errors, []));
console.log(`${engine}: ${passed} passed`);
await browser.close();
