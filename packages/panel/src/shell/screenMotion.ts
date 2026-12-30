import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Mount } from "effect/ui";

import { arriveTogether } from "../browser/arriveTogether.ts";
import { keepInView } from "../browser/reveal.ts";
import { Navigation, Place } from "../navigation/Navigation.ts";
import { pathOf, searchOf } from "../navigation/routes.ts";
import { isElsewhere, isHeld, screenIn, tabIn } from "../navigation/screenMove.ts";
import { readShell } from "../ui/Viewport.ts";

const isStill = () => globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches;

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

/** Focuses the screen's heading, or the first to appear while it loads, unless focus has left `from` by then. */
const focusHeading = (view: HTMLElement, from: Element | null) => {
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

/** Someone who waited this long would rather read what is there. */
const FIRST_WAITS = "2 seconds";
/** A later screen had its time while the one before stayed, and mostly has everything by now. */
const NEXT_WAITS = "300 millis";

const SCREEN = "[data-screen]";
/** Without tabs to go on with, the whole screen. */
const SECTION = `${SCREEN}:not(:has([data-section-nav])), [data-page-content]`;

const sameView = (from: Place, to: Place) => !isHeld(from, to, readShell());

/** The next screen is drawn ahead without its open file, which only starts to load once it shows. */
const opensFile = ({ search }: Place) => new URLSearchParams(search).has("file");

const sectionOf = ({ search }: Place) => new URLSearchParams(search).get("section");

export const attach = (
  view: HTMLElement,
  { onLeave, onMove, setArriving, location }: (typeof Navigation)["Service"],
) => {
  const scrolled = new Map<string, number>();
  let shown: Place | undefined;
  let stopScroll = () => {};
  let focused: Element | null = null;
  let stopFocus = () => {};
  /** Shows what there is of the screen, whole or not. */
  let stopArriving = () => {};
  const forget = onLeave((entry) => {
    focused = document.activeElement;
    if (shown?.entry === entry) scrolled.set(entry, view.scrollTop);
  });
  /** What someone is leaving takes nothing from the step itself on, not from its next frame. */
  let left: HTMLElement | null = null;
  const free = () => {
    if (left !== null) left.inert = false;
    left = null;
  };
  const headed = () => ({ path: pathOf(location()), search: searchOf(location()) });
  const release = onMove(() => {
    free();
    const to = headed();
    setArriving(shown !== undefined && isElsewhere(shown, to));
    if (shown === undefined || !isHeld(shown, to, readShell())) return;
    stopFocus();
    left = view.querySelector(screenIn(to) === screenIn(shown) ? SECTION : SCREEN);
    if (left === null) return;
    const now = document.activeElement;
    if (now instanceof HTMLElement && left.contains(now)) now.blur();
    left.inert = true;
  });
  const show = (to: Place) => {
    const from = shown;
    shown = to;
    free();
    setArriving(isElsewhere(to, headed()));
    if (from === undefined || !sameView(from, to)) {
      stopArriving();
      const screen = view.querySelector<HTMLElement>(SCREEN);
      const shell = screen?.closest<HTMLElement>("[data-slot=sidebar-wrapper]") ?? null;
      if (screen !== null && shell !== null) stopArriving = arriveTogether(screen, shell);
    }
    const kept = to.kind === "pop" ? scrolled.get(to.entry) : undefined;
    if (from !== undefined && (from.path !== to.path || tabIn(from) !== tabIn(to))) {
      stopScroll();
      stopScroll = restoreScroll(view, kept ?? 0);
    }
    const section = sectionOf(to);
    if (section !== null && kept === undefined) {
      stopScroll();
      stopScroll = keepInView(view, section);
    }
    if (from === undefined || !isElsewhere(from, to)) return;
    if (screenIn(from) !== screenIn(to)) {
      stopFocus();
      stopFocus = focusHeading(view, focused);
    }
  };
  const detach = () => {
    forget();
    release();
    setArriving(false);
    stopScroll();
    stopFocus();
    stopArriving();
  };
  return { show, stopWaiting: () => stopArriving(), detach };
};

export const FollowPlaces = Mount.makeStream(
  "FollowPlaces",
  { args: Place },
  (view: HTMLElement, _args, changes) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const navigation = yield* Navigation;
        const { show, stopWaiting } = yield* Effect.acquireRelease(
          Effect.sync(() => attach(view, navigation)),
          ({ detach }) => Effect.sync(detach),
        );
        const arriving = Stream.changesWith(
          Stream.tap(changes, (to) => Effect.sync(() => show(to))),
          sameView,
        );
        return Stream.drain(
          Stream.switchMap(Stream.zipWithIndex(arriving), ([to, index]) =>
            Stream.fromEffectDrain(
              Effect.andThen(
                Effect.sleep(index === 0 || opensFile(to) ? FIRST_WAITS : NEXT_WAITS),
                Effect.sync(stopWaiting),
              ),
            ),
          ),
        );
      }),
    ),
);

export const scrollToTop = Effect.sync(() =>
  document
    .querySelector("main [data-slot=scroll-area-viewport]")
    ?.scrollTo({ top: 0, behavior: isStill() ? "instant" : "smooth" }),
);
