/**
 * The panel's rhythm, measured. A card holds rows that all start at one inset, and what it is about
 * stands above it on the same edges. A pane's bar keeps its outer controls as far from the sides as
 * from the top. What ends a row ends as far in as its first word starts. No text is squeezed to
 * nothing beside others that keep their room, and no button is left alone on a line.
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

  /** What a head offers stays on its title's line, but on the narrowest phones. */
  const checkActions = (head: Element) => {
    const name = words(head);
    const named = head.querySelector("h2")?.parentElement?.closest('[data-slot="group-head"] > *');
    const last = controlsOf(head).findLast((el) => !el.closest('[data-slot="group-toolbar"]'));
    if (!named || last === undefined || innerWidth < 360) return;
    if (last.getBoundingClientRect().top >= named.getBoundingClientRect().bottom)
      problems.add(`${name}: “${words(last) || "a control"}” drops under the title`);
  };

  /** A phone's cards stand on the page's one margin; a pane runs from side to side. */
  const checkMargin = (card: Element) => {
    if (!shown(card) || card.parentElement?.closest('[data-slot="card"]')) return;
    const { left, right } = card.getBoundingClientRect();
    const [before, after] = [round(left), round(innerWidth - right)];
    if (before === after && before === 16) return;
    if (before === after && before === 0) {
      const { borderTopLeftRadius, borderTopRightRadius } = getComputedStyle(card);
      if (borderTopLeftRadius !== "0px" || borderTopRightRadius !== "0px")
        problems.add(`${words(card)}: round corners against the screen's edge`);
      return;
    }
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

  const painted = (el: Element) => {
    const { backgroundColor, borderTopWidth, borderTopColor } = getComputedStyle(el);
    const clear = (color: string) => /(?:, 0|\/ 0)\)$/u.test(color);
    return !clear(backgroundColor) || (borderTopWidth !== "0px" && !clear(borderTopColor));
  };

  /** What ends a row stands 16px from the card's edge: a painted control's side, or a bare icon. */
  const checkEnds = (card: Element) => {
    if (!shown(card) || card.querySelector('[data-slot="pane-bar"]') !== null) return;
    const { right } = card.getBoundingClientRect();
    const controls = controlsOf(card).filter(painted);
    const centred = (el: Element) =>
      controls.includes(el) &&
      el.parentElement !== null &&
      getComputedStyle(el.parentElement).justifyContent === "center";
    // A copy glyph follows its value and a sort arrow its column's name, wherever those end.
    const icons = [...card.querySelectorAll("svg.lucide")].filter(
      (icon) =>
        shown(icon) &&
        icon.closest('[data-slot="copy-value"], thead') === null &&
        !controls.some((control) => control.contains(icon)),
    );
    for (const el of [...controls, ...icons]) {
      const end = right - el.getBoundingClientRect().right;
      if (end > 40 || near(end, 16) || centred(el)) continue;
      const name = el.closest("[aria-label]")?.getAttribute("aria-label") ?? words(el);
      problems.add(`${words(card)}: “${name || "icon"}” ends ${round(end)}px in`);
    }
  };

  /** An icon that ends a row, or a badge, is level with what is nearest on its line, or with the row. */
  const checkLevel = (icon: Element) => {
    // A row that unfolds is its trigger: what it opened stands below.
    const around = icon.closest(".ends-row")?.parentElement ?? icon;
    const row = around.closest('button[aria-expanded], tr, li, [data-slot="field-row"]');
    if (!shown(icon) || row === null) return;
    const at = icon.getBoundingClientRect();
    const middle = (rect: DOMRect) => (rect.top + rect.bottom) / 2;
    if (near(middle(at), middle(row.getBoundingClientRect()), 1.5)) return;
    const beside = [...row.querySelectorAll("*")]
      .filter((el) => el.childElementCount === 0 && shown(el) && !el.closest(".sr-only"))
      .map((el) => el.getBoundingClientRect())
      .filter((rect) => rect.right <= at.left && Math.abs(middle(rect) - middle(at)) < 14)
      .toSorted((a, b) => b.right - a.right)[0];
    if (beside === undefined) return;
    const off = middle(at) - middle(beside);
    if (!near(off, 0, 1.5)) {
      const name = words(icon) || icon.closest("[aria-label]")?.getAttribute("aria-label");
      problems.add(`“${name}” stands ${round(off)}px off its line`);
    }
  };

  /** The key of a row stays in the middle, however many lines its value has. */
  const checkKey = (row: Element) => {
    const key = row.querySelector(":scope > span > :first-child");
    const value = key?.nextElementSibling;
    if (!key || !value || !shown(row)) return;
    const [a, b] = [key.getBoundingClientRect(), value.getBoundingClientRect()];
    // On a phone the key stands over its value.
    if (a.right > b.left) return;
    const off = (a.top + a.bottom - b.top - b.bottom) / 2;
    if (!near(off, 0, 1.5)) problems.add(`${words(key)}: ${round(off)}px off its value's middle`);
  };

  /** A line that wraps never leaves a button alone below the words it belongs to. */
  const checkWrap = (button: Element) => {
    const line = button.parentElement;
    const before = button.previousElementSibling;
    if (!shown(button) || line === null || before === null || !shown(before)) return;
    if (getComputedStyle(line).flexWrap !== "wrap" || controlsOf(line).length > 1) return;
    if (button.getBoundingClientRect().top >= before.getBoundingClientRect().bottom)
      problems.add(`${words(line)}: “${words(button) || "a button"}” wraps alone`);
  };

  /** Rows with a line between them are a list, and a list has a card. */
  const checkRows = (list: Element) => {
    const ruled = [...list.children].filter(
      (row) => shown(row) && getComputedStyle(row).borderBottomWidth !== "0px",
    );
    if (ruled.length > 0 && list.closest('[data-slot="card"]') === null)
      problems.add(`${words(list)}: rows without a card`);
  };

  /** The page's scrollbar runs beside what scrolls, not beside the header that stays. */
  const checkScrollbar = () => {
    const header = document.querySelector("main [data-screen-header]");
    const bar = document.querySelector(
      'main > [data-slot="scroll-area"] > [data-slot="scroll-area-scrollbar"][data-orientation="vertical"]',
    );
    if (header === null || bar === null || !shown(header)) return;
    const over = header.getBoundingClientRect().bottom - bar.getBoundingClientRect().top;
    if (over > 1) problems.add(`the scrollbar reaches ${round(over)}px into the header`);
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

  /** Every table's head is as tall as the next one's, whether its columns sort or not. */
  const checkTableHead = (head: Element) => {
    // A table in a row, such as a domain's checks, is part of that row.
    if (!shown(head) || head.closest("td") !== null) return;
    const { height } = head.getBoundingClientRect();
    const right = matchMedia("(pointer: coarse)").matches ? 44 : 36;
    if (!near(height, right, 1)) problems.add(`${words(head)}: a head of ${round(height)}px`);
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
  document.querySelectorAll('main [data-slot="group-head"]').forEach(checkActions);
  document.querySelectorAll('main [data-slot="pane-bar"]').forEach(checkBar);
  document.querySelectorAll('main [data-slot="card"]').forEach(checkInset);
  document.querySelectorAll('main [data-slot="card"]').forEach(checkEnds);
  document.querySelectorAll('main [data-slot="card"] [data-row]').forEach(checkKey);
  document
    .querySelectorAll('main [data-slot="card"] :is(.ends-row svg, [data-slot="badge"])')
    .forEach(checkLevel);
  document.querySelectorAll('main [data-slot="button"]').forEach(checkWrap);
  document.querySelectorAll("main :is(ul, ol)").forEach(checkRows);
  document
    .querySelectorAll(
      "main :is([data-table-frame], [data-server-table]) thead > tr, main div.column-head",
    )
    .forEach(checkTableHead);
  checkScrollbar();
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
