/**
 * The panel's rhythm, measured. A card holds rows that all start at one inset, and what it is about
 * stands above it on the same edges. A pane's bar keeps its outer controls as far from the sides as
 * from the top. No text is squeezed to nothing beside others that keep their room.
 */

/** Runs in the page. Says what breaks the rhythm, in words; nothing when it holds. */
export function probeRhythm(): ReadonlyArray<string> {
  const problems = new Set<string>();
  const words = (el: Element) => (el.textContent ?? "").trim().replace(/\s+/gu, " ").slice(0, 32);
  const near = (a: number, b: number, slack = 1) => Math.abs(a - b) <= slack;
  const round = (value: number) => Math.round(value * 10) / 10;
  const shown = (el: Element) =>
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    el.getBoundingClientRect().width > 2;
  const boxes = (els: ReadonlyArray<Element>) => {
    const rects = els.filter(shown).map((el) => el.getBoundingClientRect());
    return {
      left: Math.min(...rects.map((rect) => rect.left)),
      right: Math.max(...rects.map((rect) => rect.right)),
      top: Math.min(...rects.map((rect) => rect.top)),
      heights: new Set(rects.map((rect) => round(rect.height))),
    };
  };
  const CONTROL =
    '[data-slot="button"], [data-slot="dropdown-menu-trigger"], [data-slot="input-group"], [data-slot="select-trigger"], [data-slot="input"], [data-compact-control]';
  /** The controls painted in `el`, without those inside another, such as a search's clear button. */
  const controlsOf = (el: Element) =>
    [...el.querySelectorAll(CONTROL)].filter(
      (control) => shown(control) && !control.parentElement?.closest(CONTROL),
    );

  const checkHead = (head: Element) => {
    const card = head.parentElement?.querySelector(':scope > [data-slot="card"]');
    if (!card || !shown(head) || !shown(card)) return;
    const name = words(head);
    const edge = card.getBoundingClientRect();
    const parts = boxes(
      [...head.children].flatMap((part) =>
        part.matches('[data-slot="group-toolbar"]') ? [...part.children] : [part],
      ),
    );
    const { heights } = boxes(controlsOf(head));
    if (!near(parts.left, edge.left))
      problems.add(`${name}: starts ${round(parts.left - edge.left)}px in`);
    if (parts.right > edge.right + 1)
      problems.add(`${name}: ends ${round(parts.right - edge.right)}px out`);
    if (heights.size > 1) problems.add(`${name}: controls ${[...heights].join(", ")}px tall`);
  };

  /** A phone's cards stand on the page's one margin; a pane runs from side to side. */
  const checkMargin = (card: Element) => {
    if (!shown(card) || card.parentElement?.closest('[data-slot="card"]')) return;
    const { left, right } = card.getBoundingClientRect();
    const [before, after] = [round(left), round(innerWidth - right)];
    if (before === after && (before === 0 || before === 16)) return;
    // Two cards side by side share the margins between them.
    if (before !== 16 && after !== 16)
      problems.add(`${words(card)}: ${before}px and ${after}px beside a card`);
  };

  /** What a screen stacks shares one left and one right edge. */
  const checkColumn = (column: Element) => {
    const edge = column.getBoundingClientRect();
    const phone = getComputedStyle(column).paddingLeft !== "0px";
    for (const block of column.children) {
      if (!shown(block) || getComputedStyle(block).position === "fixed") continue;
      const rect = block.getBoundingClientRect();
      const [before, after] = [round(rect.left - edge.left), round(edge.right - rect.right)];
      if (near(before, after) && (near(before, 0) || (phone && near(before, 16)))) continue;
      problems.add(`${words(block)}: ${before}px and ${after}px inside the column`);
    }
  };

  /** A card's rows, tables and lists all start 16px in; what is centred or indented starts later. */
  const checkInset = (card: Element) => {
    if (!shown(card) || card.querySelector('[data-slot="pane-bar"]') !== null) return;
    const { left } = card.getBoundingClientRect();
    for (const el of card.querySelectorAll("svg.lucide, a, button, span, p, td, h3, div")) {
      const text = [...el.childNodes].find((node) => node.nodeType === 3 && node.nodeValue?.trim());
      if (!shown(el) || (text === undefined && el.localName !== "svg")) continue;
      const range = document.createRange();
      range.selectNodeContents(text ?? el);
      const start = (text === undefined ? el : range).getBoundingClientRect().left;
      if (start >= left - 1 && start < left + 15 && el.closest(".sr-only, thead") === null)
        problems.add(`${words(card)}: “${words(el) || "icon"}” starts ${round(start - left)}px in`);
    }
  };

  const checkBar = (bar: Element) => {
    const controls = controlsOf(bar);
    if (!shown(bar) || controls.length === 0) return;
    const edge = bar.getBoundingClientRect();
    const outer = boxes(controls);
    const top = outer.top - edge.top;
    const right = edge.right - outer.right;
    const left = outer.left - edge.left;
    const name = words(bar) || "bar";
    if (!near(right, top, 2))
      problems.add(`${name}: ${round(top)}px above, ${round(right)}px right`);
    // A bar that starts with words sets them where the rows below start; only a control is measured.
    if (left < 24 && !near(left, top, 2))
      problems.add(`${name}: ${round(top)}px above, ${round(left)}px left`);
  };

  const checkText = (el: Element) => {
    if (el.childElementCount > 0 || el.scrollWidth <= el.clientWidth + 1 || !shown(el)) return;
    if (getComputedStyle(el).textOverflow !== "ellipsis") return;
    if (el.clientWidth < Math.min(40, el.scrollWidth * 0.4))
      problems.add(`“${words(el)}” is squeezed to ${el.clientWidth} of ${el.scrollWidth}px`);
  };

  /** A search's icon and text start at the same place in every one. */
  const checkSearch = (box: Element) => {
    const icon = box.querySelector("svg")?.getBoundingClientRect().left;
    const input = box.querySelector("input");
    if (!shown(box) || icon === undefined || input === null) return;
    const { left } = box.getBoundingClientRect();
    const { paddingLeft, borderLeftWidth } = getComputedStyle(input);
    const text =
      input.getBoundingClientRect().left + parseFloat(paddingLeft) + parseFloat(borderLeftWidth);
    if (near(icon - left, 9) && near(text - left, 31)) return;
    const name = input.getAttribute("aria-label");
    problems.add(`${name}: icon ${round(icon - left)}px in, text ${round(text - left)}px in`);
  };

  document.querySelectorAll("main [data-quick-filter]").forEach(checkSearch);
  document.querySelectorAll("main [data-panel-page] > :last-child").forEach(checkColumn);
  document.querySelectorAll('main [data-slot="group-head"]').forEach(checkHead);
  document.querySelectorAll('main [data-slot="pane-bar"]').forEach(checkBar);
  document.querySelectorAll('main [data-slot="card"]').forEach(checkInset);
  if (document.documentElement.dataset["shell"] === "phone" && innerWidth < 760)
    document.querySelectorAll('main [data-slot="card"]').forEach(checkMargin);
  document.querySelectorAll("main *").forEach(checkText);
  return [...problems];
}

/** Runs in the page. Where the controls above a list stand, and the list under them. */
export function headOf(search: string): ReadonlyArray<string> {
  const input = document.querySelector(`main input[aria-label="${search}"]`);
  const head = input?.closest('[data-slot="group-head"]');
  if (!head) return [];
  const controls = head.querySelectorAll(
    '[data-quick-filter], [data-slot="select-trigger"], [data-slot="dropdown-menu-trigger"], [data-slot="button"], [role="group"]:not([data-slot])',
  );
  return [...controls, ...(head.nextElementSibling ? [head.nextElementSibling] : [])]
    .filter((el) => el.checkVisibility() && !el.parentElement?.closest("[data-quick-filter]"))
    .map((el) => {
      const { left, top } = el.getBoundingClientRect();
      const name = el.matches("[data-quick-filter]")
        ? "search"
        : (el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 24));
      return el.closest('[data-slot="group-head"]') === null
        ? `list at ${Math.round(top)}`
        : `${name} at ${Math.round(left)}, ${Math.round(top)}`;
    });
}
