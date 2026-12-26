import * as Effect from "effect/Effect";

/** A closing or opening dialog places focus in an animation frame of its own. */
const SETTLES_AFTER = 2;
/** A list behind a new address takes a moment to appear. */
const GIVES_UP_AFTER = 60;

export const appeared = (find: () => HTMLElement | null, frameLimit = GIVES_UP_AFTER) =>
  Effect.callback<HTMLElement | null>((resume) => {
    let frames = 0;
    let frame = 0;
    const look = () => {
      frames += 1;
      const found = frames < SETTLES_AFTER ? null : find();
      if (found !== null || frames === frameLimit) resume(Effect.succeed(found));
      else frame = requestAnimationFrame(look);
    };
    frame = requestAnimationFrame(look);
    return Effect.sync(() => cancelAnimationFrame(frame));
  });
