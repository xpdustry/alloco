import type { Page } from "@playwright/test";

const install = () => {
  const counts = { frames: 0, batches: 0, nodes: 0 };
  Object.assign(globalThis, { idleCounts: counts });
  const frame = globalThis.requestAnimationFrame.bind(globalThis);
  globalThis.requestAnimationFrame = (callback) =>
    frame((at) => {
      counts.frames += 1;
      callback(at);
    });
  new MutationObserver((changes) => {
    counts.batches += 1;
    counts.nodes += changes.length;
  }).observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });
};

const read = () => ({
  /** The newest line of the console on the page. */
  line: Math.max(
    0,
    ...[...document.querySelectorAll<HTMLElement>("[role=log] [data-seq]")].map(({ dataset }) =>
      Number(dataset["seq"]),
    ),
  ),
  ...(globalThis as unknown as { idleCounts: Record<"frames" | "batches" | "nodes", number> })
    .idleCounts,
  endless: document
    .getAnimations()
    .filter(
      (animation) =>
        animation.playState === "running" &&
        animation.effect?.getComputedTiming().iterations === Infinity,
    )
    .map((animation) => (animation instanceof CSSAnimation ? animation.animationName : "script")),
});

export const watchIdle = async (page: Page) => {
  let requests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/")) requests += 1;
  });
  await page.addInitScript(install);
  return async (during: () => Promise<unknown>) => {
    const before = await page.evaluate(read);
    const asked = requests;
    await during();
    const after = await page.evaluate(read);
    return {
      requests: requests - asked,
      frames: after.frames - before.frames,
      batches: after.batches - before.batches,
      nodes: after.nodes - before.nodes,
      lines: after.line - before.line,
      endless: after.endless,
    };
  };
};
