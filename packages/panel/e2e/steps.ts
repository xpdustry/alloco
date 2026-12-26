import type { Page } from "@playwright/test";

declare global {
  /**
   * Moves every animation of the page on by `by` milliseconds, and says whether one still runs.
   * With 0 it holds what a frame has just started, which a late next frame would find finished.
   */
  var stepAnimations: (by: number) => boolean;
}

/** Lets a test step the animations of the pages it opens, so a busy host changes nothing. */
export const stepsAnimations = (page: Page) =>
  page.addInitScript(() => {
    const stepped = new WeakSet<Animation>();
    const step = (animation: Animation, by: number) => {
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
      // Firefox rounds the time it was given to 0.2 ms: a hair short of the end is the end.
      if (at >= end - 0.25) {
        animation.finish();
        return false;
      }
      animation.currentTime = Math.min(at + by, end - 0.01);
      return true;
    };
    globalThis.stepAnimations = (by) =>
      document
        .getAnimations()
        .map((animation) => step(animation, by))
        .includes(true);
  });
