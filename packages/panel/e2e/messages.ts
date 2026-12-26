/**
 * Runs in the page. Says which messages cannot be read at a glance, in words. A message has a title,
 * at most two short sentences and one action. It names things, and a command stands in a CopyValue.
 */
export function probeMessages(): ReadonlyArray<string> {
  const PARAGRAPH = 160;
  /** Two that explain, and one that says when. */
  const SENTENCES = 3;
  const ID =
    /\b(?:alr|aud|bak|bld|bpl|dnr|dom|ins|int|inv|mem|mfl|op|org|per|prj|prt|rcp|rcv|rng|rol|run|sbk|scv|ses|shr|spc|tok|unt|upl|val|var|vol)_[0-9a-z]{6,26}\b/u;
  const INSTANT = /\b\d{4}-\d{2}-\d{2}(?:T| \d{2}:\d{2})/u;
  const COMMAND =
    /`|\b(?:alloco (?:backup|install|node|operation|recover|system|unit|update|volume) [a-z]|docker (?:exec|logs|ps|run|start|stop) |ctr -n )/u;
  /** What someone else wrote, or a value that is not a sentence. */
  const QUOTED =
    '[data-slot="copy-value"], pre, textarea, input, table, [role=log], [aria-label^="Log lines"], [role=textbox], .cm-editor, [aria-hidden=true], .sr-only';
  const problems = new Set<string>();
  const shown = (el: Element) =>
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    el.getBoundingClientRect().width > 2;

  /** The words of `el` itself, with each value to copy as one letter. */
  const said = (el: Element): string =>
    [...el.childNodes]
      .map((node) => {
        if (node instanceof Text) return node.data;
        if (!(node instanceof Element) || !shown(node)) return "";
        return node.matches(QUOTED) ? "x" : said(node);
      })
      .join("");
  const wordsOf = (el: Element) => said(el).trim().replace(/\s+/gu, " ");
  const report = (text: string, what: string) => problems.add(`“${text.slice(0, 48)}” ${what}`);
  const isInline = (el: Element) => getComputedStyle(el).display.startsWith("inline");
  /** The elements that hold a run of text: a paragraph, and not the spans in it. */
  const paragraphsIn = (root: Element) =>
    [root, ...root.querySelectorAll("*")].filter(
      (el) =>
        shown(el) &&
        el.closest(QUOTED) === null &&
        !(isInline(el) && el !== root) &&
        [...el.childNodes].some(
          (node) =>
            (node instanceof Text && node.data.trim() !== "") ||
            (node instanceof Element && isInline(node) && !node.matches("button, a")),
        ),
    );

  const checkWords = (el: Element) => {
    const text = wordsOf(el);
    if (text.split(" ").length < 4) return;
    if (ID.test(text)) report(text, "names a thing by its ID");
    if (INSTANT.test(text)) report(text, "gives a moment that is not relative");
    const code = [...el.querySelectorAll("code")].some((each) => each.textContent.includes(" "));
    if (COMMAND.test(text) || code) report(text, "has a command in a sentence");
  };

  const MESSAGE = '[data-slot="alert"], [role=alert], [role=status], .toast-root';
  const messages = [...document.querySelectorAll(MESSAGE)].filter(
    (el) => shown(el) && !el.matches(QUOTED),
  );
  const checkLength = (message: Element) => {
    for (const text of paragraphsIn(message).map(wordsOf))
      if (text.length > PARAGRAPH) report(text, `runs on for ${text.length} letters`);
  };
  const checkBody = (body: Element) => {
    if (!shown(body) || body.querySelector("ul, ol, dl") !== null) return;
    const count = paragraphsIn(body)
      .map(wordsOf)
      .filter((text) => text !== "x")
      .flatMap((text) => text.split(/[.!?]\s+(?=\p{Lu}|x)/u)).length;
    if (count > SENTENCES) report(wordsOf(body), `is ${count} sentences under one title`);
  };
  messages.forEach(checkLength);
  document.querySelectorAll('[data-slot="alert-description"]').forEach(checkBody);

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
  const linesOf = (el: Element) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const tops = [...range.getClientRects()].filter(({ width }) => width > 1).map(({ top }) => top);
    const { lineHeight, fontSize } = getComputedStyle(el);
    const line = parseFloat(lineHeight) || parseFloat(fontSize) * 1.5;
    return Math.round((Math.max(...tops) - Math.min(...tops)) / line) + 1;
  };
  const checkTone = (el: Element) => {
    const isText = [...el.childNodes].some((node) => node instanceof Text && node.data.trim());
    if (!isText || !shown(el) || el.closest(QUOTED) !== null) return;
    const lines = tones.has(getComputedStyle(el).color) ? linesOf(el) : 1;
    if (lines > 1) report(wordsOf(el), `is ${lines} coloured lines`);
  };
  for (const root of document.querySelectorAll(
    "main, [role=dialog], [role=alertdialog], .toast-root",
  )) {
    paragraphsIn(root).forEach(checkWords);
    if (innerWidth >= 1024) root.querySelectorAll("*").forEach(checkTone);
  }
  return [...problems];
}
