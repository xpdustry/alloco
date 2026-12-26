import type * as Scheduler from "effect/Scheduler";

const FIRST_STEPS = 64;

/**
 * Lets a fiber take its first steps before it gives the browser a turn. `HtmlScheduler` also stops
 * a fiber that has only begun when the task's 5 ms are spent, as they are once a large screen has
 * rendered. The small layer of a component then came a task late, and until it came the component
 * showed none of its queries, not even those already read.
 */
export const promptly = (scheduler: Scheduler.Scheduler): Scheduler.Scheduler => ({
  executionMode: scheduler.executionMode,
  shouldYield: (fiber) => fiber.currentOpCount > FIRST_STEPS && scheduler.shouldYield(fiber),
  makeDispatcher: () => scheduler.makeDispatcher(),
});
