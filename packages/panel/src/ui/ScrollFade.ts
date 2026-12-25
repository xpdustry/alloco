import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Mount } from "effect/ui";

const FADES = ["fade-above", "fade-below", "fade-both"] as const;

/** Fades a vertical list out towards the edges with more of it beyond. */
const attach = (box: HTMLElement) => {
  const read = () => {
    const above = box.scrollTop > 1;
    const below = box.scrollTop + box.clientHeight < box.scrollHeight - 1;
    const fade = above ? (below ? "fade-both" : "fade-above") : below ? "fade-below" : null;
    box.classList.remove(...FADES);
    if (fade !== null) box.classList.add(fade);
  };
  const observer = new ResizeObserver(read);
  observer.observe(box);
  if (box.firstElementChild !== null) observer.observe(box.firstElementChild);
  box.addEventListener("scroll", read, { passive: true });
  return () => {
    observer.disconnect();
    box.removeEventListener("scroll", read);
  };
};

export const ScrollFade = Mount.makeStream("ScrollFade", {}, (box: HTMLElement) =>
  Stream.unwrap(
    Effect.as(
      Effect.acquireRelease(
        Effect.sync(() => attach(box)),
        (detach) => Effect.sync(detach),
      ),
      Stream.never,
    ),
  ),
);
