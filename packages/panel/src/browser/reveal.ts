import { watchSize } from "../ui/watchSize.ts";

/** A fold's own button, and what is given `reveals`. */
const ASKS = 'button[aria-expanded="false"]:not([aria-haspopup], [role]), [data-reveals]';
const INPUTS = ["wheel", "touchstart", "pointerdown", "keydown", "input", "click"];

interface Opened {
  readonly part: Element;
  /** What grows around it. */
  readonly box: Element;
  /** Whether the pressed control stays in view above it. */
  readonly holds: boolean;
}

interface Asked {
  readonly control: Element;
  opened: Opened | null;
}
let latest: Asked | null = null;

/** Tells a control that asked to reveal what it opens. Does nothing when none did. */
export const arrived = (opened: Opened) => {
  if (latest === null) return;
  const around = latest.control.closest('section, form, [role="dialog"]') ?? document.body;
  const outer = latest.opened === null || opened.box.contains(latest.opened.box);
  if (outer && around.contains(opened.box)) latest.opened = opened;
};

/** A copied value, and a fold pressed again as it closes, are in the page already. */
const unfoldedBy = (trigger: Element): Opened | null => {
  const content = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
  const box = content?.closest('[data-slot="disclosure-panel"], .value-disclosure') ?? null;
  return box === null ? null : { part: box, box, holds: true };
};

const px = (value: string) => Number.parseFloat(value) || 0;

const scrollerOf = (part: Element) => {
  for (let at = part.parentElement; at !== null; at = at.parentElement) {
    const scrolls = at.scrollHeight > at.clientHeight + 1;
    if (scrolls && /auto|scroll/u.test(getComputedStyle(at).overflowY)) return at;
    if (at.matches('[role="dialog"]')) return null;
  }
  return null;
};

/** Keeps `part` in view each time its box grows, until something else scrolls. */
const follow = ({ part, box, holds }: Opened, control: Element, reader: AbortController) => {
  let scroller: HTMLElement | null = null;
  let written = 0;
  const show = () => {
    const next = scrollerOf(box);
    if (next === null || reader.signal.aborted) return;
    if (next !== scroller) {
      scroller = next;
      written = next.scrollTop;
      // The browser would scroll too, to keep what is read in place.
      next.style.overflowAnchor = "none";
      reader.signal.addEventListener("abort", () => (next.style.overflowAnchor = ""));
    }
    // What shrinks for a moment takes the page along, which is not the reader.
    const most = next.scrollHeight - next.clientHeight;
    if (Math.abs(next.scrollTop - Math.min(written, most)) > 1) return reader.abort();
    const { scrollPaddingTop, scrollPaddingBottom } = getComputedStyle(next);
    const view = next.getBoundingClientRect();
    const footer = next.querySelector<HTMLElement>(".wizard-footer")?.offsetHeight ?? 0;
    const { top, bottom } = part.getBoundingClientRect();
    const held = control.getBoundingClientRect();
    const start =
      holds && control.isConnected ? held.top - px(getComputedStyle(control).scrollMarginTop) : top;
    const end = Math.max(Math.min(bottom, box.getBoundingClientRect().bottom), held.bottom);
    const by = Math.min(
      end + 1 - view.bottom + Math.max(footer, px(scrollPaddingBottom)),
      start - view.top - px(scrollPaddingTop),
    );
    if (by >= 1) next.scrollTop += Math.floor(by);
    written = next.scrollTop;
  };
  reader.signal.addEventListener("abort", watchSize([box], show));
  return show;
};

const reveal = (control: Element) => {
  const reader = new AbortController();
  const { signal } = reader;
  const stop = () => reader.abort();
  for (const type of INPUTS)
    document.addEventListener(type, stop, { capture: true, passive: true, signal });
  const asked: Asked = { control, opened: null };
  latest = asked;
  let opened: Opened | null = null;
  let show: (() => void) | undefined;
  // What a press opens is there within a few frames. A later arrival is not its answer.
  const look = (frame: number) => {
    opened ??= asked.opened ?? unfoldedBy(control);
    if (signal.aborted || (opened === null && frame === 5)) return stop();
    if (opened !== null) show ??= follow(opened, control, reader);
    // Firefox may show several frames before a fold starts to open.
    const shut = opened?.box.clientHeight === 0;
    if (frame < 5 || (shut && frame < 60)) return void requestAnimationFrame(() => look(frame + 1));
    const moving = (opened?.box.getAnimations({ subtree: true }) ?? []).filter(
      ({ effect, playState }) =>
        playState !== "finished" && effect?.getComputedTiming().endTime !== Infinity,
    );
    if (moving.length > 0)
      return void Promise.allSettled(moving.map(({ finished }) => finished)).then(() => look(60));
    show?.();
    stop();
  };
  requestAnimationFrame(() => look(0));
};

/** Scrolls to what a press on a fold's own button, or on a control given `reveals`, opens. */
export const watchReveals = () =>
  document.addEventListener(
    "click",
    ({ target }) => {
      const pressed = target instanceof Element ? target.closest("button, [role=checkbox]") : null;
      if (pressed?.matches(ASKS) === true) reveal(pressed);
    },
    true,
  );
