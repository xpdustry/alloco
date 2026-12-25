import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import { Mount } from "effect/ui";

import { Navigation, Place } from "../navigation/Navigation.ts";

const Shown = Schema.Struct({
  ...Place.fields,
  screen: Schema.String,
  depth: Schema.Finite,
  root: Schema.NullOr(Schema.String),
  tab: Schema.optionalKey(Schema.String),
  /** The folder or file open in Files, empty at the top of the first volume. */
  folder: Schema.String,
  /** Whether that is a file, which has the header to itself. */
  file: Schema.Boolean,
  phone: Schema.Boolean,
});
type Shown = typeof Shown.Type;

const PANEL_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

const isStill = () => globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches;

const samePlace = (from: Shown, to: Shown) =>
  from.path === to.path && from.tab === to.tab && from.folder === to.folder;

const foldersDeep = (folder: string) =>
  Math.max(1, folder.split("/").filter(Str.isNonEmpty).length);

const directionOf = (from: Shown, to: Shown) => {
  const steps = to.idx - from.idx;
  const deeper =
    from.path === to.path
      ? foldersDeep(to.folder) - foldersDeep(from.folder)
      : to.depth - from.depth;
  if (deeper > 0 && steps >= 0) return 1;
  if (deeper < 0 && (to.root === from.root || steps === -1)) return -1;
  return 0;
};

const BELOW_HEADER = "[data-screen-header] ~ *";
const ALL_BUT_PRINT = `[data-screen-title], [data-screen-header] [data-section-nav], ${BELOW_HEADER}`;

const moveIn = (screen: Element, from: Shown, to: Shown) => {
  const direction = directionOf(from, to);
  const titled = from.screen !== to.screen || from.file || to.file;
  const moving = new Map<Element, Animation>();
  let latest: Animation | undefined;
  const join = () => {
    if (latest?.playState === "finished") return observer.disconnect();
    const reached = latest?.currentTime ?? 0;
    for (const part of screen.querySelectorAll(titled ? ALL_BUT_PRINT : BELOW_HEADER)) {
      if (moving.has(part)) continue;
      latest = part.animate(
        {
          opacity: [0, 1],
          ...(direction === 0 ? {} : { translate: [`${direction * 3}rem 0`, "0 0"] }),
        },
        { duration: direction === 0 ? 180 : 260, easing: PANEL_EASE },
      );
      latest.currentTime = reached;
      moving.set(part, latest);
    }
  };
  const observer = new MutationObserver(join);
  observer.observe(screen, { childList: true, subtree: true });
  join();
  return () => {
    observer.disconnect();
    for (const animation of moving.values()) animation.cancel();
  };
};

const restoreScroll = (view: HTMLElement, top: number) => {
  view.scrollTop = top;
  let frame = 0;
  let tries = 60;
  const retry = () => {
    if (view.scrollTop >= top - 1 || --tries === 0) return;
    view.scrollTop = top;
    frame = requestAnimationFrame(retry);
  };
  const stop = () => cancelAnimationFrame(frame);
  view.addEventListener("wheel", stop, { once: true, passive: true });
  view.addEventListener("touchstart", stop, { once: true, passive: true });
  if (top > 0) frame = requestAnimationFrame(retry);
  return () => {
    stop();
    view.removeEventListener("wheel", stop);
    view.removeEventListener("touchstart", stop);
  };
};

/** Focuses the screen's heading, or the first to appear while it loads, unless focus moves on before. */
const focusHeading = (view: HTMLElement) => {
  const from = document.activeElement;
  const take = () => {
    const heading = view.querySelector<HTMLElement>("h1[data-page-heading]");
    if (heading === null) return false;
    const now = document.activeElement;
    if (now === from || now === null || now === document.body)
      heading.focus({ preventScroll: true });
    return true;
  };
  const observer = new MutationObserver(() => {
    if (take()) observer.disconnect();
  });
  if (!take()) observer.observe(view, { childList: true, subtree: true });
  return () => observer.disconnect();
};

const attach = (view: HTMLElement, onLeave: (typeof Navigation)["Service"]["onLeave"]) => {
  const scrolled = new Map<string, number>();
  let shown: Shown | undefined;
  let stopScroll = () => {};
  let stopMotion = () => {};
  let stopFocus = () => {};
  const forget = onLeave((entry) => {
    if (shown?.entry === entry) scrolled.set(entry, view.scrollTop);
  });
  const show = (to: Shown) => {
    const from = shown;
    shown = to;
    if (from === undefined || samePlace(from, to)) return;
    if (from.path !== to.path || from.tab !== to.tab) {
      stopScroll();
      stopScroll = restoreScroll(view, to.kind === "pop" ? (scrolled.get(to.entry) ?? 0) : 0);
    }
    if (from.screen !== to.screen) {
      stopFocus();
      stopFocus = focusHeading(view);
    }
    stopMotion();
    const screen = view.querySelector("[data-screen]");
    const moves = to.phone && !to.animated && screen !== null && !isStill();
    stopMotion = moves ? moveIn(screen, from, to) : () => {};
  };
  const detach = () => {
    forget();
    stopScroll();
    stopMotion();
    stopFocus();
  };
  return { show, detach };
};

export const FollowPlaces = Mount.makeStream(
  "FollowPlaces",
  { args: Shown },
  (view: HTMLElement, _args, changes) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { onLeave } = yield* Navigation;
        const { show } = yield* Effect.acquireRelease(
          Effect.sync(() => attach(view, onLeave)),
          ({ detach }) => Effect.sync(detach),
        );
        return Stream.drain(Stream.tap(changes, (to) => Effect.sync(() => show(to))));
      }),
    ),
);

export const scrollToTop = Effect.sync(() =>
  document
    .querySelector("main [data-slot=scroll-area-viewport]")
    ?.scrollTo({ top: 0, behavior: isStill() ? "instant" : "smooth" }),
);
