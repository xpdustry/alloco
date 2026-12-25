import * as CodemirrorLanguage from "@codemirror/language";
import * as CodemirrorView from "@codemirror/view";
import * as LezerHighlight from "@lezer/highlight";
import * as StyleMod from "style-mod";

const { tags: t } = LezerHighlight;

/**
 * CSP (style-src 'self') blocks CodeMirror's inline <style> injection. Mounting once with
 * document.head hidden forces CodeMirror to use constructable adoptedStyleSheets, which CSP allows
 * and subsequent editors reuse.
 */
export const adoptEditorStyles = () => {
  Object.defineProperty(document, "head", { configurable: true, value: null });
  try {
    StyleMod.StyleModule.mount(document, []);
  } finally {
    Reflect.deleteProperty(document, "head");
  }
};

const mix = (color: string, percent: number) =>
  `color-mix(in oklab, var(${color}) ${percent}%, transparent)`;

const PALETTE = {
  key: "#7dd3fc",
  string: "#a7d7a8",
  number: "#fdba74",
  keyword: "#d8b4fe",
  call: "#93c5fd",
  type: "#67e8f9",
  escape: "#f9a8d4",
  comment: "#78716c",
  punctuation: "var(--muted-foreground)",
};

const view = CodemirrorView.EditorView.theme(
  {
    "&": {
      height: "100%",
      color: "var(--foreground)",
      backgroundColor: "transparent",
      fontSize: "12px",
    },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": {
      fontFamily: "inherit",
      lineHeight: "16px",
    },
    ".cm-content": { padding: "8px 0", caretColor: "var(--foreground)" },
    ".cm-line": { padding: "0 10px" },
    ".cm-gutters": {
      // Opaque (editor-paper in styles/panel.css): long lines scroll underneath it.
      backgroundColor: "var(--editor-gutter)",
      color: mix("--muted-foreground", 60),
      borderRight: `1px solid ${mix("--border", 60)}`,
    },
    ".cm-lineNumbers .cm-gutterElement": {
      padding: "0 10px",
      minWidth: "0",
      fontVariantNumeric: "tabular-nums",
    },
    ".cm-activeLine": { backgroundColor: mix("--foreground", 4) },
    ".cm-activeLineGutter": { backgroundColor: mix("--foreground", 4), color: "var(--foreground)" },
    "&:not(.cm-focused) .cm-activeLine, &:not(.cm-focused) .cm-activeLineGutter": {
      backgroundColor: "transparent",
      color: "inherit",
    },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--foreground)" },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
      { backgroundColor: mix("--info", 22) },
    ".cm-selectionMatch": { backgroundColor: mix("--foreground", 10) },
    ".cm-templateVariable": { backgroundColor: mix("--brand", 12), borderRadius: "3px" },
    ".cm-templateVariable, .cm-templateVariable span": { color: PALETTE.number },
    "&.cm-focused .cm-matchingBracket, .cm-matchingBracket": {
      backgroundColor: mix("--foreground", 12),
      outline: `1px solid ${mix("--foreground", 30)}`,
    },
    "&.cm-focused .cm-nonmatchingBracket": { backgroundColor: mix("--destructive", 30) },
    ".cm-searchMatch": {
      backgroundColor: mix("--warning", 18),
      outline: `1px solid ${mix("--warning", 35)}`,
      borderRadius: "2px",
    },
    ".cm-searchMatch.cm-searchMatch-selected, .cm-searchMatch-selected .cm-selectionMatch": {
      backgroundColor: mix("--warning", 45),
      outline: "1px solid var(--warning)",
    },
    // Hide CodeMirror's built-in search panel; CodeFindBar renders the UI while the panel enables match highlighting.
    ".cm-panels": { display: "none" },
    ".cm-specialChar": { color: "var(--destructive-foreground)" },
  },
  { dark: true },
);

const syntax = CodemirrorLanguage.HighlightStyle.define([
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: PALETTE.comment },
  { tag: [t.meta, t.documentMeta, t.processingInstruction], color: PALETTE.comment },
  {
    tag: [t.propertyName, t.attributeName, t.definition(t.variableName), t.labelName],
    color: PALETTE.key,
  },
  { tag: [t.string, t.quote, t.character, t.special(t.string)], color: PALETTE.string },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit], color: PALETTE.number },
  {
    tag: [t.keyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword, t.operatorKeyword],
    color: PALETTE.keyword,
  },
  { tag: [t.modifier, t.self], color: PALETTE.keyword },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName],
    color: PALETTE.call,
  },
  { tag: [t.typeName, t.className, t.namespace, t.tagName], color: PALETTE.type },
  { tag: [t.special(t.variableName), t.standard(t.variableName)], color: PALETTE.number },
  { tag: [t.escape, t.regexp], color: PALETTE.escape },
  { tag: [t.punctuation, t.bracket, t.separator, t.angleBracket], color: PALETTE.punctuation },
  { tag: t.operator, color: "var(--sidebar-foreground)" },
  { tag: t.heading, color: PALETTE.call, fontWeight: "600" },
  { tag: [t.link, t.url], color: PALETTE.key, textDecoration: "underline" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strong, fontWeight: "600" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.inserted, color: "var(--success-foreground)" },
  { tag: t.deleted, color: "var(--destructive-foreground)" },
  { tag: t.invalid, color: "var(--destructive-foreground)" },
]);

export const codeTheme = [view, CodemirrorLanguage.syntaxHighlighting(syntax)];
