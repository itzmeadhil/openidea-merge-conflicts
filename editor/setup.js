/** What every pane shares: the look and behaviour of OpenIDEA's own editor, which is
 *  CodeMirror too. The colours are CSS variables, set per theme in web/index.html. */
import { EditorState } from "@codemirror/state";
import { EditorView, ViewPlugin, drawSelection, highlightSpecialChars, keymap } from "@codemirror/view";
import { HighlightStyle, bracketMatching, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { defaultKeymap } from "@codemirror/commands";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { tags as t } from "@lezer/highlight";
import { languageFor } from "./languages.js";

const color = (tag, name, more) => ({ tag, color: `var(--syn-${name})`, ...more });

// The tag → colour mapping of OpenIDEA's openideaHighlightStyle, for the bundled grammars.
const highlighting = HighlightStyle.define([
  color(t.link, "link", { textDecoration: "underline" }),
  color(t.quote, "string"),
  color([t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword, t.modifier, t.unit], "keyword"),
  color([t.null, t.bool, t.processingInstruction], "keyword"),
  color(t.self, "self"),
  color([t.string, t.special(t.string), t.character, t.attributeValue, t.docString], "string"),
  color(t.escape, "escape"),
  color(t.regexp, "regexp"),
  color([t.number, t.integer, t.float], "number"),
  color([t.typeName, t.className, t.definition(t.typeName), t.namespace], "type"),
  color([t.standard(t.variableName), t.standard(t.typeName), t.standard(t.function(t.variableName))], "builtin"),
  color([t.function(t.variableName), t.function(t.propertyName), t.function(t.definition(t.variableName)),
    t.definition(t.function(t.variableName)), t.function(t.definition(t.propertyName))], "function"),
  color([t.comment, t.lineComment, t.blockComment, t.docComment], "comment"),
  color([t.meta, t.annotation, t.macroName, t.special(t.brace)], "decorator"),
  { tag: t.documentMeta, color: "var(--fg-editor)" },
  color([t.constant(t.variableName), t.atom, t.special(t.variableName), t.labelName], "constant"),
  color([t.variableName, t.definition(t.variableName), t.local(t.variableName)], "variable"),
  color([t.propertyName, t.definition(t.propertyName)], "property"),
  color(t.attributeName, "attribute"),
  color([t.tagName, t.angleBracket], "tag"),
  color([t.punctuation, t.bracket, t.separator, t.operator, t.derefOperator], "punct"),
  color(t.invalid, "invalid"),
  color(t.heading, "heading", { fontWeight: "700" }),
  color(t.url, "link"),
  color(t.monospace, "string"),
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.strikethrough, textDecoration: "line-through" },
]);

/** The file's own indentation: a tab, or its narrowest run of leading spaces. */
export function indentOf(text) {
  let spaces = 0;
  for (const line of text.slice(0, 50_000).split("\n")) {
    if (line.startsWith("\t")) return "\t";
    const width = /^ +(?=[^ *])/.exec(line)?.[0].length ?? 0;
    if (width > 1 && (spaces === 0 || width < spaces)) spaces = width;
  }
  return " ".repeat(Math.min(spaces || 2, 8));
}

/** The width of the line numbers as `--gutter`: what sticks to the left edge of the text stops there. */
const gutterWidth = ViewPlugin.fromClass(class {
  constructor(view) { this.measure(view); }
  update(u) { if (u.geometryChanged) this.measure(u.view); }
  measure(view) {
    view.requestMeasure({
      key: this,
      read: () => view.scrollDOM.querySelector(".cm-gutters")?.offsetWidth ?? 0,
      write: (width) => view.dom.style.setProperty("--gutter", `${width}px`),
    });
  }
});

/** Alt+↑ / Alt+↓ step through the conflicts here instead of moving lines. */
const keys = defaultKeymap.filter((k) => k.key !== "Alt-ArrowUp" && k.key !== "Alt-ArrowDown");

export const editorBase = (fileName, indent) => [
  // Documents are LF inside the page: positions must not depend on stray carriage returns.
  EditorState.lineSeparator.of("\n"),
  EditorState.tabSize.of(4),
  indentUnit.of(indent),
  EditorState.allowMultipleSelections.of(true),
  highlightSpecialChars(),
  drawSelection(),
  gutterWidth,
  bracketMatching(),
  highlightSelectionMatches(),
  search({ top: true }),
  syntaxHighlighting(highlighting),
  languageFor(fileName),
  keymap.of([...searchKeymap, ...keys]),
  EditorView.contentAttributes.of({ spellcheck: "false" }),
];
