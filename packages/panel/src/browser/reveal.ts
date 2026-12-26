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

/** A copied value is in the page already. */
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

/** Keeps `part` in view each time its box grows. */
const follow = ({ part, box, holds }: Opened, control: Element, signal: AbortSignal) => {
  const show = () => {
    const next = scrollerOf(box);
    if (next === null || signal.aborted) return;
    const { scrollPaddingTop, scrollPaddingBottom } = getComputedStyle(next);
    const view = next.getBoundingClientRect();
    const footer =
      next.querySelector<HTMLElement>(".wizard-footer:not([hidden] *)")?.offsetHeight ?? 0;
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
  };
  signal.addEventListener("abort", watchSize([box], show));
  return show;
};

const reveal = (control: Element) => {
  const reader = new AbortController();
  const { signal } = reader;
  const asked: Asked = { control, opened: null };
  latest = asked;
  const stop = () => {
    reader.abort();
    if (latest === asked) latest = null;
  };
  for (const type of INPUTS)
    document.addEventListener(type, stop, { capture: true, passive: true, signal });
  let opened: Opened | null = null;
  let show: (() => void) | undefined;
  // What a press opens is there within a few frames. A later arrival is not its answer.
  const look = (frame: number) => {
    opened ??= asked.opened ?? unfoldedBy(control);
    if (signal.aborted || (opened === null && frame === 5)) return stop();
    if (opened !== null) show ??= follow(opened, control, signal);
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

/** Keeps a section of the page in `view` while what is around it loads, until the reader does anything. */
export const keepInView = (view: Element, id: string) => {
  const reader = new AbortController();
  const { signal } = reader;
  const stop = () => reader.abort();
  const show = () =>
    document.getElementById(id)?.closest("section")?.scrollIntoView({ block: "nearest" });
  signal.addEventListener("abort", watchSize([...view.children], show));
  for (const type of INPUTS)
    document.addEventListener(type, stop, { capture: true, passive: true, signal });
  // A screen reader moves the focus without a key or a pointer. The panel itself focuses the heading.
  document.addEventListener(
    "focusin",
    ({ target }) => {
      const section = document.getElementById(id)?.closest("section");
      if (!(target instanceof Element) || target.matches("h1[data-page-heading]")) return;
      if (section?.contains(target) !== true) stop();
    },
    { signal },
  );
  return stop;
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
