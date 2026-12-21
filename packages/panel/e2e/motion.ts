/**
 * Measures what moves while something opens, closes or changes, on every frame. It runs in the page
 * and steps the animations itself, 60 frames to their second, so a busy host changes nothing.
 */
import type { Locator } from "@playwright/test";

/** What follows the trigger, the top edge of the dialog around it, or the page beside it. */
type Watch = "follow" | "dialog" | "page";

interface Sample {
  /** Where each thing that may be pushed stands. */
  readonly at: ReadonlyArray<number>;
  readonly width: number;
  /** An animation moved on since the last sample. */
  readonly moving: boolean;
}

/** Presses `trigger` and samples until everything is still again. Runs in the page. */
const sample = async (trigger: Element, watch: Watch) => {
  const FRAME = 1000 / 60;
  const dialog = trigger.closest('[role="dialog"], [role="alertdialog"]');
  const stage = dialog ?? document.querySelector("main") ?? document.body;
  const holders: Array<Element> = [];
  for (let at = trigger.parentElement; at !== null && at !== stage; at = at.parentElement)
    holders.push(at);
  const read = (moving: boolean): Sample => {
    const { top, left, width } = stage.getBoundingClientRect();
    const from = trigger.getBoundingClientRect().top;
    // What follows a fold stands at the foot of something that holds it.
    const feet = () => holders.map((holder) => holder.getBoundingClientRect().bottom - from);
    const at = { follow: feet, dialog: () => [top], page: () => [left] }[watch]();
    return { at, width, moving };
  };
  /** A browser that has nothing to show, or no time to, may skip frames: goes on without one. */
  const orLate = <T>(frame: Promise<T>, late: () => T) =>
    Promise.race([frame, new Promise<T>((done) => setTimeout(() => done(late()), 250))]);
  /** The boxes this frame paints: after layout, and after the page's own observers have had their say. */
  const painted = (moving: boolean) =>
    new Promise<Sample>((resolve) => {
      const observer = new ResizeObserver(() => {
        observer.disconnect();
        resolve(read(moving));
      });
      observer.observe(document.documentElement);
      // A page at rest draws nothing more by itself, and the observer would wait for ever.
      requestAnimationFrame(() => {});
    });
  const stepped = new Set<Animation>();
  /** Moves one animation a frame on, and says whether it could. */
  const step = (animation: Animation) => {
    const end = Number(animation.effect?.getComputedTiming().endTime);
    if (!Number.isFinite(end) || animation.playState === "finished") return false;
    const at = Number(animation.currentTime);
    if (!stepped.has(animation)) {
      // Its first frame is where it starts from: that far, nothing may have moved.
      animation.pause();
      animation.currentTime = 0;
      stepped.add(animation);
      return false;
    }
    // The browser rounds the time it was given: a hair short of the end is the end.
    if (at >= end - 0.02) {
      animation.finish();
      return false;
    }
    animation.currentTime = Math.min(at + FRAME, end - 0.01);
    return true;
  };

  const samples = [read(false)];
  (trigger as HTMLElement).click();
  // Quiet for a while: nothing moves, nothing loads.
  for (let quiet = 0; quiet < 8 && samples.length < 400;) {
    await orLate(new Promise(requestAnimationFrame), () => 0);
    const moving = document.getAnimations().map(step).includes(true);
    const last = samples.at(-1)!;
    const next = await orLate(painted(moving), () => read(moving));
    samples.push(next);
    const still = next.at.every((at, index) => Math.abs(at - last.at[index]!) < 0.1);
    const loading = stage.querySelector('[data-slot="spinner"]') !== null;
    quiet = still && !moving && !loading ? quiet + 1 : 0;
  }
  return {
    samples,
    reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
    height: innerHeight,
  };
};

/** The largest share of its way it covers in one frame: `--ease-panel` peaks at 23.7% @ 300ms and 28.1% @ 250ms. */
const SHARE = { follow: 0.25, dialog: 0.25, page: 0.3 } as const;

/** Presses `trigger`, and says what moved badly, along which path and how far. */
export const motionOf = async (trigger: Locator, watch: Watch = "follow") => {
  const { samples, reduced, height } = await trigger.evaluate(sample, watch);
  const [first] = samples;
  if (first === undefined) throw new Error("nothing was sampled");
  const wayOf = (each: ReadonlyArray<number>) => each.at(-1)! - each[0]!;
  // The foot that moved most: a taller page around it may have had room to spare.
  const path = first.at
    .map((_, index) => samples.map(({ at }) => at[index]!))
    .reduce((most, each) => (Math.abs(wayOf(each)) > Math.abs(wayOf(most)) + 0.5 ? each : most));
  const travelled = wayOf(path);
  // A dialog rises only for the part of a fold that finds no room below.
  const share = SHARE[watch] * (watch === "dialog" ? height : Math.abs(travelled));
  const issues = samples.slice(1).flatMap(({ width, moving }, index) => {
    const by = path[index + 1]! - path[index]!;
    return [
      ...(Math.abs(width - first.width) > 0.5 && watch === "dialog"
        ? [`width ${first.width} became ${width}`]
        : []),
      ...(by * Math.sign(travelled || 1) < -1 ? [`frame ${index + 1} went back ${by}`] : []),
      ...(!reduced && Math.abs(by) > 1 + (moving ? share : 0)
        ? [`frame ${index + 1} jumped ${by}`]
        : []),
    ];
  });
  // Without motion it opens at once, and once more for what it had to load.
  const moves = path.filter((at, index) => index > 0 && Math.abs(at - path[index - 1]!) > 1).length;
  if (reduced && watch === "follow" && moves > 2) issues.push(`moved ${moves} times`);
  return { issues: issues.slice(0, 6), path, travelled };
};

/** Runs in the page. Presses a box to tick, and names what in its list no longer stands where it did. */
export const shiftsOf = (box: Locator) =>
  box.evaluate(async (element: HTMLElement) => {
    const list = element.closest("ul, [role=group], [role=menu], [role=dialog]") ?? document.body;
    const parts = [list, ...list.querySelectorAll("*")].filter(
      (part) => part.closest('[data-slot="checkbox-indicator"]') === null,
    );
    const places = () =>
      parts.map((part) => {
        const { left, top, width, height } = part.getBoundingClientRect();
        return [left, top, width, height];
      });
    const before = places();
    element.click();
    for (let frame = 0; frame < 3; frame++)
      await new Promise((resolve) => requestAnimationFrame(resolve));
    return places().flatMap((now, index) => {
      const by = Math.max(...now.map((at, side) => Math.abs(at - before[index]![side]!)));
      const part = parts[index]!;
      return part.isConnected && by > 0.05
        ? [`${part.tagName} “${part.textContent?.trim().slice(0, 20)}” by ${by.toFixed(2)}px`]
        : [];
    });
  });
