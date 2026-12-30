/**
 * Runs in the page. Says which messages cannot be read at a glance, in words. A message has a title,
 * at most two short sentences and one action. It names things, and a command stands in a CopyValue.
 */
export function probeMessages(): ReadonlyArray<string> {
  const PARAGRAPH = 160;
  const SHORT = 60;
  /** Two that explain, and one that says when. */
  const SENTENCES = 3;
  /** An ID has a digit, which a name such as `run_server` does not need. A path may hold one. */
  const ID =
    /(?<![/\w])(?:alr|aud|bak|bld|bpl|dnr|dom|ins|int|inv|mem|mfl|op|org|per|prj|prt|rcp|rcv|rng|rol|run|sbk|scv|ses|shr|spc|tok|unt|upl|val|var|vol)_(?=[a-z]*\d)[0-9a-z]{6,26}\b/u;
  const INSTANT = /\b\d{4}-\d{2}-\d{2}(?:T| \d{2}:\d{2})/u;
  const COMMAND =
    /\b(?:alloco (?:backup|install|node|operation|recover|system|unit|update|volume) [a-z]|docker (?:exec|logs|ps|run|start|stop) |ctr -n |chattr [-+])/u;
  /** What someone else wrote, or a value that is not a sentence. */
  const QUOTED =
    '[data-slot="copy-value"], [data-slot="plain-value"], svg, pre, textarea, input, [role=log], [aria-label^="Log lines"], [role=textbox], .cm-editor, [aria-hidden=true], .sr-only';
  const MESSAGE = '[data-slot="alert"], [role=alert], [role=status], .toast-root';
  const problems = new Set<string>();
  const report = (text: string, what: string) => problems.add(`“${text.slice(0, 48)}” ${what}`);

  const swatch = document.body.appendChild(document.createElement("i"));
  const tones = new Set(
    ["--warning", "--warning-foreground", "--destructive", "--destructive-foreground"].map(
      (name) => {
        swatch.style.color = `var(${name})`;
        return getComputedStyle(swatch).color;
      },
    ),
  );
  swatch.remove();

  interface Paragraph {
    readonly el: Element;
    readonly text: string;
    readonly toned: boolean;
  }
  const paragraphs: Array<Paragraph> = [];
  /** Reads `el` once, and returns the words that belong to the paragraph around it. */
  const read = (el: Element): string => {
    if (el.matches(QUOTED)) return "x";
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")
      return "";
    let own = "";
    let toned = false;
    for (const node of el.childNodes) {
      if (node instanceof Element) own += read(node);
      else if (node instanceof Text) {
        own += node.data;
        toned ||= node.data.trim() !== "" && tones.has(style.color);
      }
    }
    if (style.display.startsWith("inline") && !toned) return own;
    const text = own.trim().replace(/\s+/gu, " ");
    if (text !== "" && el.getBoundingClientRect().width > 2) paragraphs.push({ el, text, toned });
    return style.display.startsWith("inline") ? own : "";
  };

  const linesOf = (el: Element) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const tops = [...range.getClientRects()].filter(({ width }) => width > 1).map(({ top }) => top);
    const { lineHeight, fontSize } = getComputedStyle(el);
    const line = parseFloat(lineHeight) || parseFloat(fontSize) * 1.5;
    return Math.round((Math.max(...tops) - Math.min(...tops)) / line) + 1;
  };

  document
    .querySelectorAll("main, [role=dialog], [role=alertdialog], .toast-root")
    .forEach((root) => read(root));

  const checkWords = ({ text }: Paragraph) => {
    if (ID.test(text)) report(text, "names a thing by its ID");
    if (INSTANT.test(text)) report(text, "gives a moment that is not relative");
    if (text.split(" ").length > 3 && COMMAND.test(text))
      report(text, "has a command in a sentence");
  };
  const checkLength = ({ el, text }: Paragraph) => {
    if (text.length > PARAGRAPH && el.closest(MESSAGE) !== null)
      report(text, `runs on for ${text.length} letters`);
  };
  /** A short text may wrap where there is little room. A paragraph in colour is longer than one. */
  const checkTone = ({ el, text, toned }: Paragraph) => {
    if (!toned || text.length <= SHORT || el.closest('[data-slot="alert-title"]') !== null) return;
    const lines = linesOf(el);
    if (lines > 1) report(text, `is ${lines} coloured lines`);
  };
  const bodies = new Map<Element, number>();
  const countSentences = ({ el, text }: Paragraph) => {
    const body = el.closest('[data-slot="alert-description"]');
    if (body === null || text === "x" || el.closest("li, dd, dt") !== null) return;
    bodies.set(body, (bodies.get(body) ?? 0) + text.split(/[.!?]\s+(?=\p{Lu}|x)/u).length);
  };
  /** A message about a card stands above it. One about a row, or in a form, stays with that. */
  const OWN =
    'li, tr, form, [role=dialog], [data-slot="disclosure-panel"], [data-slot="field-row"]';
  for (const notice of document.querySelectorAll('main [data-slot="alert"][data-layout="block"]')) {
    const card = notice.closest('[data-slot="card"]');
    if (card === null || !notice.checkVisibility() || notice.closest(OWN) !== null) continue;
    if (card.querySelector('[data-slot="pane-bar"]') === null)
      report(notice.textContent.trim(), "stands inside its card");
  }
  for (const check of [checkWords, checkLength, checkTone, countSentences])
    paragraphs.forEach(check);
  for (const [body, count] of bodies)
    if (count > SENTENCES) report(body.textContent.trim(), `is ${count} sentences under one title`);
  return [...problems];
}
