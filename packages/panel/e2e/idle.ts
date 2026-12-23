/**
 * Counts what a page does while nobody touches it: React commits and the components they ran,
 * frame callbacks, requests, and animations that never end. It counts work rather than CPU time,
 * which a shared runner cannot hold steady, so a busy host changes nothing.
 */
import type { Page } from "@playwright/test";

interface Counts {
  commits: number;
  rendered: number;
  frames: number;
}

interface Fiber {
  readonly type: unknown;
  readonly flags: number;
  readonly alternate: Fiber | null;
  readonly child: Fiber | null;
  readonly sibling: Fiber | null;
}

/** Runs in the page before React loads: React reports each commit to a devtools hook it finds. */
const install = () => {
  const counts: Counts = { commits: 0, rendered: 0, frames: 0 };
  // As React DevTools tells a render: the component ran, and a subtree whose children are the
  // previous commit's very fibers was skipped. Function components only, so a floor rather than a
  // census: enough to tell one render from one per server.
  const ran = (fiber: Fiber, mounting: boolean): number => {
    const before = mounting ? null : fiber.alternate;
    let total = typeof fiber.type === "function" && (fiber.flags & 1) !== 0 ? 1 : 0;
    if (before !== null && fiber.child === before.child) return total;
    for (let child = fiber.child; child !== null; child = child.sibling) {
      total += ran(child, before === null);
    }
    return total;
  };
  const renderers = new Map<number, unknown>();
  Object.assign(globalThis, {
    idleCounts: counts,
    __REACT_DEVTOOLS_GLOBAL_HOOK__: {
      isDisabled: false,
      supportsFiber: true,
      renderers,
      inject: (renderer: unknown) => renderers.set(renderers.size + 1, renderer).size,
      onCommitFiberRoot: (_id: number, root: { readonly current: Fiber }) => {
        counts.commits += 1;
        counts.rendered += ran(root.current, false);
      },
      onPostCommitFiberRoot: () => {},
      onCommitFiberUnmount: () => {},
      checkDCE: () => {},
    },
  });
  const frame = globalThis.requestAnimationFrame.bind(globalThis);
  globalThis.requestAnimationFrame = (callback) =>
    frame((at) => {
      counts.frames += 1;
      callback(at);
    });
};

/** Runs in the page: the counts so far, and the animations that would run for ever. */
const read = () => ({
  ...(globalThis as unknown as { idleCounts: Counts }).idleCounts,
  endless: document
    .getAnimations()
    .filter(
      (animation) =>
        animation.playState === "running" &&
        animation.effect?.getComputedTiming().iterations === Infinity,
    )
    .map((animation) => (animation instanceof CSSAnimation ? animation.animationName : "script")),
});

/** Counts from the page's first script on. Call before the page loads. */
export const watchIdle = async (page: Page) => {
  let requests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/v1/")) requests += 1;
  });
  await page.addInitScript(install);
  /** What the page did over `ms` of nobody touching it. */
  return async (ms: number) => {
    const before = await page.evaluate(read);
    const asked = requests;
    await page.waitForTimeout(ms);
    const after = await page.evaluate(read);
    return {
      commits: after.commits - before.commits,
      rendered: after.rendered - before.rendered,
      frames: after.frames - before.frames,
      requests: requests - asked,
      endless: after.endless,
    };
  };
};
