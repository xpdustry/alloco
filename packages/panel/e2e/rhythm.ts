/**
 * The panel's rhythm, measured. A card holds rows that all start at one inset, and what it is about
 * stands above it on the same edges. A pane's bar keeps its outer controls as far from the sides as
 * from the top. What ends a row ends as far in as its first word starts. No text is squeezed to
 * nothing beside others that keep their room, and no button is left alone on a line. The figures of a
 * list stand in columns, and what unfolds keeps its first line.
 */

/** Runs in the page. Says what breaks the rhythm, in words; nothing when it holds. */
export function probeRhythm(): ReadonlyArray<string> {
  const problems = new Set<string>();
  const words = (el: Element) => (el.textContent ?? "").trim().replace(/\s+/gu, " ").slice(0, 32);
  const near = (a: number, b: number, slack = 1) => Math.abs(a - b) <= slack;
  const round = (value: number) => Math.round(value * 10) / 10;
  /** Where the page lays a card out: inside its border, which overhangs that box by its width. */
  const edgeOf = (card: Element) => {
    const { left, right } = card.getBoundingClientRect();
    const style = getComputedStyle(card);
    return {
      left: left + parseFloat(style.borderLeftWidth),
      right: right - parseFloat(style.borderRightWidth),
    };
  };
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
    const edge = edgeOf(card);
    const parts = boxes(
      [...head.children].flatMap((part) =>
        part.matches('[data-slot="group-toolbar"]') || getComputedStyle(part).display === "contents"
          ? [...part.children]
          : [part],
      ),
    );
    // Buttons that share a frame, such as the views of a list, are one control as tall as it.
    const { heights } = boxes(
      controlsOf(head).map((control) => control.closest('[role="group"]') ?? control),
    );
    if (!near(parts.left, edge.left))
      problems.add(`${name}: starts ${round(parts.left - edge.left)}px in`);
    if (parts.right > edge.right + 1)
      problems.add(`${name}: ends ${round(parts.right - edge.right)}px out`);
    if (heights.size > 1) problems.add(`${name}: controls ${[...heights].join(", ")}px tall`);
  };

  /** What a head offers stays on its title's line, but on the narrowest phones. */
  const checkActions = (head: Element) => {
    const name = words(head);
    const named = head.querySelector("h2")?.parentElement;
    const last = controlsOf(head).findLast((el) => !el.closest('[data-slot="group-toolbar"]'));
    if (!named || last === undefined || innerWidth < 360) return;
    if (last.getBoundingClientRect().top >= named.getBoundingClientRect().bottom)
      problems.add(`${name}: “${words(last) || "a control"}” drops under the title`);
  };

  const rowsOf = (el: Element) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const tops = [...range.getClientRects()].filter(({ width }) => width > 1).map(({ top }) => top);
    return tops
      .toSorted((a, b) => a - b)
      .filter((top, at, all) => at === 0 || top - all[at - 1]! > 6).length;
  };

  /** What a head says about its card has the head's width, not what its buttons leave of it. */
  const checkAbout = (head: Element) => {
    const edge = head.getBoundingClientRect();
    for (const about of head.querySelectorAll('[data-slot="group-facts"]')) {
      const { width } = about.getBoundingClientRect();
      if (shown(about) && rowsOf(about) > 2 && width < edge.width * 0.75)
        problems.add(`${words(head)}: “${words(about)}” squeezed to ${round(width)}px`);
    }
  };

  /** A value of several facts stands beside its name: dropped under it, it reads as another row. */
  const checkValue = (row: Element) => {
    const line = row.firstElementChild;
    const [name, value] = line?.children ?? [];
    if (!name || !value || line?.childElementCount !== 2 || innerWidth < 360 || !shown(row)) return;
    if (value.childElementCount < 2 && value.querySelector('[data-slot="badge"]') === null) return;
    if (value.querySelector("button[data-slot], input, [role=group]") !== null) return;
    if (value.getBoundingClientRect().top >= name.getBoundingClientRect().bottom)
      problems.add(`${words(name)}: “${words(value)}” drops under its name`);
  };

  /** One line of facts, from the width of a common phone up. */
  const checkOneLine = (line: Element) => {
    if (innerWidth >= 390 && shown(line) && rowsOf(line) > 1)
      problems.add(`“${words(line)}” takes ${rowsOf(line)} lines`);
  };

  /**
   * A name such as `my-server-data` breaks at its hyphens only where no line could hold it. One
   * hyphen alone is also in words.
   */
  const checkNames = (root: Element) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const el = node.parentElement;
      if (el === null || !shown(el) || el.closest(".cm-editor, pre, [role=log], textarea") !== null)
        continue;
      for (const { 0: name, index } of (node.nodeValue ?? "").matchAll(
        /[a-z0-9]+(?:-[a-z0-9]+){2,}/gu,
      )) {
        let block = el;
        while (getComputedStyle(block).display.startsWith("inline") && block.parentElement !== null)
          block = block.parentElement;
        // In a sentence, a name breaks like any other word.
        if (block.textContent?.trim() !== name) continue;
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + name.length);
        const parts = [...range.getClientRects()].filter(({ width }) => width > 1);
        if (new Set(parts.map(({ top }) => Math.round(top))).size < 2) continue;
        const wide = parts.reduce((sum, { width }) => sum + width, 0);
        const card = el.closest(
          '[data-slot="card"], [data-slot="dropdown-menu-content"], [role=dialog]',
        );
        const room = (card ?? root).getBoundingClientRect().width;
        if (wide < room * 0.7) problems.add(`“${name}” breaks in two, and fits on a line`);
      }
    }
  };

  /** A phone's cards stand on the page's one margin; a pane runs from side to side. */
  const checkMargin = (card: Element) => {
    if (!shown(card) || card.parentElement?.closest('[data-slot="card"]')) return;
    const { left, right } = edgeOf(card);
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
    const { left } = edgeOf(card);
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
    const { backgroundColor, borderLeftWidth, borderLeftColor } = getComputedStyle(el);
    const clear = (color: string) => /(?:, 0|\/ 0)\)$/u.test(color);
    return !clear(backgroundColor) || (borderLeftWidth !== "0px" && !clear(borderLeftColor));
  };

  /** What ends a row stands 16px from the card's edge: a painted control's side, or a bare icon. */
  const checkEnds = (card: Element) => {
    if (!shown(card) || card.querySelector('[data-slot="pane-bar"]') !== null) return;
    const { right } = edgeOf(card);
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

  /** What each row of a list measures stands under the row above's, whatever its digits. */
  const checkColumns = (list: Element) => {
    const seen = new Map<number, readonly [name: string, starts: string]>();
    for (const figures of list.querySelectorAll("[data-columns]")) {
      const row = figures.closest("li");
      if (row === null || row.parentElement !== list || !shown(figures)) continue;
      const { left: outer, right, width } = row.getBoundingClientRect();
      // The rule between two columns of rows is part of the second.
      const left = outer + row.clientLeft;
      // Figures that end a column line up on its right.
      const end = getComputedStyle(figures).textAlign === "right";
      const starts = [...figures.children]
        .map((cell) => cell.getBoundingClientRect())
        .map((cell) => Math.round(end ? right - cell.right : cell.left - left))
        .join(", ");
      const name = words(row);
      const [other, those] = seen.get(Math.round(width)) ?? [name, starts];
      if (those !== starts)
        problems.add(`${name}: figures at ${starts}, not at ${those} like “${other}”`);
      seen.set(Math.round(width), [other, those]);
    }
  };

  /** The two lines of a phone's row, a name over its state, are level with those of its readings. */
  const checkReadings = (readings: Element) => {
    const lines = [...(readings.previousElementSibling?.children ?? [])];
    const label = readings.querySelector("small");
    const value = label?.nextElementSibling;
    const [name, state] = lines;
    // A row with a third line centres its readings beside all three.
    if (!name || !state || !label || !value || lines.length > 2 || !shown(readings)) return;
    const middle = (el: Element) => {
      const { top, bottom } = el.getBoundingClientRect();
      return (top + bottom) / 2;
    };
    for (const [one, other] of [
      [name, label],
      [state, value],
    ] as const) {
      const off = middle(other) - middle(one);
      if (!near(off, 0))
        problems.add(`${words(name)}: “${words(other)}” ${round(off)}px off its line`);
    }
  };

  /** A value that unfolds grows down: what stands beside its first line stays there. */
  const checkUnfolded = (value: Element) => {
    const copy = value.closest('[data-slot="plain-value"]');
    const whole = copy?.parentElement;
    if (!copy || !whole || !shown(value)) return;
    const line = value.getBoundingClientRect().top + 8;
    const row = value.closest('tr, li, [data-slot="field-row"]')?.getBoundingClientRect();
    const [above, below] = [
      value.getBoundingClientRect().top - (row?.top ?? 0),
      (row?.bottom ?? innerHeight) - value.getBoundingClientRect().bottom,
    ];
    if (row !== undefined && (above < 5 || below < 5))
      problems.add(
        `“${words(value)}”: ${round(above)}px above and ${round(below)}px below it in its row`,
      );
    const beside = [...(whole.parentElement?.children ?? [])].filter((el) => el !== whole);
    const parts = [...whole.querySelectorAll("svg"), ...beside].filter((el) => {
      const rect = el.getBoundingClientRect();
      return shown(el) && rect.bottom > value.getBoundingClientRect().top;
    });
    for (const part of parts) {
      const { top, bottom } = part.getBoundingClientRect();
      const off = (top + bottom) / 2 - line;
      if (!near(off, 0, 2))
        problems.add(
          `“${words(part) || "icon"}” ${round(off)}px off the first line of “${words(value)}”`,
        );
    }
  };

  /** What ends a list and brings more of it answers from side to side. */
  const checkMore = (button: Element) => {
    const card = button.closest('[data-slot="card"]');
    const line = button.parentElement;
    if (!card || !line || !shown(button) || button.closest('[data-slot="empty"]')) return;
    if (!/^(?:Load|Show) (?:more|older)/u.test(words(button))) return;
    const { width } = button.getBoundingClientRect();
    const room = card.clientWidth;
    if (!near(width, room, 2))
      problems.add(`“${words(button)}” answers on ${round(width)} of its row's ${round(room)}px`);
  };

  /** A head is as tall with a button as without one, so that a title holds still between tabs. */
  const checkHeadHeight = (head: Element) => {
    const line = head.querySelector("h2")?.parentElement;
    if (!line || !shown(line)) return;
    const tall = 32;
    const { height } = line.getBoundingClientRect();
    if (height < tall - 1) problems.add(`${words(head)}: a title's line of ${round(height)}px`);
  };

  /** A finger gets more room around a button, not a larger button. */
  const checkButton = (button: Element) => {
    const { width, height } = button.getBoundingClientRect();
    const { borderLeftWidth, borderLeftColor, backgroundColor } = getComputedStyle(button);
    const isClear = (color: string) => /(?:, |\/ )0\)$|transparent/u.test(color);
    const isPainted =
      !isClear(backgroundColor) || (borderLeftWidth !== "0px" && !isClear(borderLeftColor));
    // A card that opens a menu, such as the workspace's, is a row: all of it is the target.
    const isRow =
      button.matches('[data-slot="dropdown-menu-trigger"]') && width > innerWidth * 0.75;
    if (shown(button) && isPainted && !isRow && height > 33)
      problems.add(`“${words(button) || button.ariaLabel}” paints ${round(height)}px tall`);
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
    const right =
      matchMedia("(pointer: coarse)").matches &&
      document.documentElement.dataset["shell"] === "phone"
        ? 44
        : 36;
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
  document.querySelectorAll('main [data-slot="group-head"]').forEach(checkAbout);
  document.querySelectorAll('main [data-slot="field-row"]').forEach(checkValue);
  document.querySelectorAll("main [data-one-line]").forEach(checkOneLine);
  document
    .querySelectorAll('main [data-slot="card"], [data-slot="dropdown-menu-content"]')
    .forEach(checkNames);
  document.querySelectorAll('main [data-slot="pane-bar"]').forEach(checkBar);
  document.querySelectorAll('main [data-slot="card"]').forEach(checkInset);
  document.querySelectorAll('main [data-slot="card"]').forEach(checkEnds);
  document.querySelectorAll('main [data-slot="card"] [data-row]').forEach(checkKey);
  document
    .querySelectorAll('main [data-slot="card"] :is(.ends-row svg, [data-slot="badge"])')
    .forEach(checkLevel);
  document.querySelectorAll('main [data-slot="button"]').forEach(checkWrap);
  document
    .querySelectorAll('[data-slot="button"]:not(.h-auto), [data-slot="dropdown-menu-trigger"]')
    .forEach(checkButton);
  document.querySelectorAll("main :is(ul, ol)").forEach(checkColumns);
  document.querySelectorAll('main [data-slot="mobile-readings"]').forEach(checkReadings);
  document.querySelectorAll("main .value-disclosure[data-open]").forEach(checkUnfolded);
  document.querySelectorAll('main [data-slot="card"] button').forEach(checkMore);
  document.querySelectorAll('main [data-slot="group-head"]').forEach(checkHeadHeight);
  document.querySelectorAll("main :is(ul, ol)").forEach(checkRows);
  document
    .querySelectorAll(
      "main :is([data-table-frame], [data-server-table]) thead > tr, main div.column-head",
    )
    .forEach(checkTableHead);
  if (document.documentElement.dataset["shell"] === "phone" && innerWidth < 760)
    document.querySelectorAll('main [data-slot="card"]').forEach(checkMargin);
  document.querySelectorAll("main *").forEach(checkText);
  return [...problems];
}

/**
 * Runs in the page. What a reader needs from every screen: each level of heading at its own size,
 * the same air between groups and between controls, siblings with the same corners, a name on every
 * control, and no text cut where nothing shows the rest. Says what is off, in words.
 */
export function probeLook(): ReadonlyArray<string> {
  const problems = new Set<string>();
  const words = (el: Element) => (el.textContent ?? "").trim().replace(/\s+/gu, " ").slice(0, 32);
  const near = (a: number, b: number) => Math.abs(a - b) <= 1;
  const round = (value: number) => Math.round(value * 10) / 10;
  const shown = (el: Element) =>
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    el.getBoundingClientRect().width > 2;
  const all = (selector: string) => [...document.querySelectorAll(selector)].filter(shown);

  /** A page's title is 20px, or 30 over a desktop's print, a group's 16 and semibold, a row's 14. */
  const checkHeading = (heading: Element) => {
    const { fontSize, fontWeight } = getComputedStyle(heading);
    const wanted = () => {
      if (heading.localName === "h1")
        return heading.closest('[data-slot="imprime"]') === null ? ["20px"] : ["20px", "30px"];
      if (heading.closest('[data-slot="card"]') !== null) return ["12px", "14px"];
      // A list of links wears the small labels of the sidebar it stands in for.
      const group = heading.localName === "h2" && heading.closest("section[data-scope]") === null;
      return group ? ["16px"] : [fontSize];
    };
    if (!wanted().includes(fontSize) || (fontSize === "16px" && Number(fontWeight) < 600))
      problems.add(`“${words(heading)}”: a ${fontSize}/${fontWeight} ${heading.localName}`);
  };

  /** 12px from a head to its card, wherever a head that sticks keeps its own air. */
  const checkHeadGap = (head: Element) => {
    const card = head.nextElementSibling;
    if (card === null || !shown(card)) return;
    const { paddingBottom } = getComputedStyle(head);
    const foot = head.getBoundingClientRect().bottom - parseFloat(paddingBottom);
    const gap = card.getBoundingClientRect().top - foot;
    if (!near(gap, 12)) problems.add(`${words(head)}: ${round(gap)}px above its card`);
  };

  const checkGroupGap = (group: Element) => {
    let next = group.nextElementSibling;
    while (next !== null && !shown(next)) next = next.nextElementSibling;
    if (next === null || !next.matches('[data-slot="group"]')) return;
    const gap = next.getBoundingClientRect().top - group.getBoundingClientRect().bottom;
    if (gap > 0 && (gap < 23 || gap > 29))
      problems.add(`${words(group)}: ${round(gap)}px above the next group`);
  };

  /** What stands above a card is as tall as a button's default size, with 8px between controls. */
  const checkControls = (head: Element) => {
    const CONTROL =
      '[data-slot="button"], [data-slot="dropdown-menu-trigger"], [data-slot="input-group"], [data-slot="select-trigger"], [role="group"]';
    const tall = 32;
    const boxes = [...head.querySelectorAll(CONTROL)]
      .filter((el) => shown(el) && !el.parentElement?.closest(CONTROL))
      .map((el) => ({
        name: el.getAttribute("aria-label") ?? words(el),
        ...el.getBoundingClientRect().toJSON(),
      }));
    for (const box of boxes) {
      if (!near(box.height, tall))
        problems.add(`${words(head)}: “${box.name}” is ${round(box.height)}px tall, not ${tall}`);
      for (const other of boxes) {
        const gap = other.left - box.right;
        if (gap > -1 && gap < 7 && other.top < box.bottom && other.bottom > box.top)
          problems.add(`${words(head)}: “${box.name}” and “${other.name}” ${round(gap)}px apart`);
      }
    }
  };

  /** Cards beside or under each other share their corners and their edge. */
  const checkSiblings = (card: Element) => {
    const twin = [...(card.parentElement?.children ?? [])].find(
      (el) => el !== card && el.matches('[data-slot="card"]') && shown(el),
    );
    if (twin === undefined) return;
    for (const part of ["borderRadius", "borderLeftWidth"] as const) {
      const [a, b] = [getComputedStyle(card)[part], getComputedStyle(twin)[part]];
      if (a !== b) problems.add(`“${words(card)}” and “${words(twin)}”: ${part} ${a} and ${b}`);
    }
  };

  const nameOf = (el: Element) => {
    const by = (el.getAttribute("aria-labelledby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "");
    const labels =
      el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.labels : null;
    const inside = [...el.querySelectorAll("[aria-label], [alt]")].map(
      (part) => part.getAttribute("aria-label") ?? part.getAttribute("alt"),
    );
    return [
      el.getAttribute("aria-label"),
      ...by,
      ...[...(labels ?? [])].map((label) => label.textContent),
      ...(el.matches("input, textarea") ? [] : [el.textContent, ...inside]),
    ].some((name) => (name ?? "").trim() !== "");
  };

  const checkName = (control: Element) => {
    if (control.closest("[aria-hidden=true], [inert]") !== null || nameOf(control)) return;
    const near = control.closest('[data-slot="group"], [data-slot="card"], main, header');
    problems.add(
      `a ${control.getAttribute("role") ?? control.localName} without a name in “${near ? words(near) : "the page"}”`,
    );
  };

  /** What is cut opens, unfolds or says the rest when it is pressed or pointed at, or says it elsewhere. */
  const checkCut = (el: Element) => {
    const { textOverflow, webkitLineClamp } = getComputedStyle(el);
    const across = textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1;
    const down = webkitLineClamp !== "none" && el.scrollHeight > el.clientHeight + 1;
    if (!across && !down) return;
    // A phone's header says under its name where Back leads, which has that as its own title.
    if (el.closest("[data-facts]") !== null) return;
    // The page's title says its crumb's whole name.
    const text = el.textContent?.trim();
    if (all("h1").some((heading) => heading.textContent?.trim() === text)) return;
    const presses = "a[href], button:not(:disabled), [data-slot$=trigger], label";
    if (el.closest(presses) !== null || el.querySelector(presses) !== null) return;
    // The chevron beside a value unfolds it.
    const value = el.closest('[data-slot="plain-value"]');
    if (value?.nextElementSibling?.matches("button[aria-expanded]")) return;
    // A row's link may lie over its words. Only what is on the screen can be hit.
    const scroller = el.closest('[data-slot="scroll-area-viewport"]');
    const before = scroller?.scrollTop ?? 0;
    el.scrollIntoView({ block: "center", behavior: "instant" });
    const { left, top, width, height } = el.getBoundingClientRect();
    const hit = document.elementFromPoint(left + width / 2, top + height / 2);
    scroller?.scrollTo({ top: before, behavior: "instant" });
    if (hit?.closest(presses)) return;
    problems.add(`“${words(el)}” is cut, and nothing shows the rest`);
  };

  all("main :is(h1, h2, h3, h4):not(.sr-only)").forEach(checkHeading);
  all('main [data-slot="group-head"]').forEach(checkHeadGap);
  all('main [data-slot="group-head"]').forEach(checkControls);
  all('main [data-slot="group"]').forEach(checkGroupGap);
  all('main [data-slot="card"]').forEach(checkSiblings);
  all(
    "a[href], button, input:not([type=hidden]), textarea, [role=button], [role=switch], [role=checkbox], [role=slider], [role=combobox], [role=menuitem], [role=tab]",
  ).forEach(checkName);
  all("main *, [data-chrome-bar] *").forEach(checkCut);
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
  // A status for screen readers may stand between the head and its list.
  let list = head.nextElementSibling;
  while (list !== null && getComputedStyle(list).position === "absolute")
    list = list.nextElementSibling;
  if (list === null) throw new Error(`no list under “${search}”`);
  // Its first card's edge, as a card's border overhangs the box that a grid of them starts at.
  const edge = list.matches('[data-slot="card"]')
    ? list
    : (list.querySelector('[data-slot="card"]') ?? list);
  return [...controls, edge]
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
