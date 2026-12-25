import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command } from "effect/ui";

import { listen } from "./listen.ts";

/** `ios` has no install prompt: the person adds the panel to the Home Screen by hand. */
export const InstallWay = Schema.Literals(["prompt", "ios"]);
type InstallWay = typeof InstallWay.Type;

interface InstallPrompt extends Event {
  readonly prompt: () => Promise<void>;
  readonly userChoice: Promise<{ readonly outcome: "accepted" | "dismissed" }>;
}

const isInstallPrompt = (event: Event): event is InstallPrompt =>
  "prompt" in event && typeof event.prompt === "function";

const STANDALONE = "(display-mode: standalone)";

const isStandalone = ({ navigator, matchMedia }: typeof globalThis) =>
  matchMedia(STANDALONE).matches || ("standalone" in navigator && navigator.standalone === true);

/** An iPad reports itself as a Mac with a touchscreen. */
const isApple = ({ navigator }: typeof globalThis) =>
  /iPhone|iPad|iPod/u.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/** Chromium can offer the install as soon as the page loads, so `main.ts` calls this at once. */
export const watchInstall = () => {
  let offer: InstallPrompt | null = null;
  let installed = false;
  const listeners = new Set<(way: InstallWay | null) => void>();
  const read = (): InstallWay | null => {
    if (installed || isStandalone(globalThis)) return null;
    if (offer !== null) return "prompt";
    return isApple(globalThis) ? "ios" : null;
  };
  const changed = () => {
    for (const notify of listeners) notify(read());
  };
  globalThis.addEventListener("beforeinstallprompt", (event) => {
    if (!isInstallPrompt(event)) return;
    event.preventDefault();
    installed = false;
    offer = event;
    changed();
  });
  globalThis.addEventListener("appinstalled", () => {
    installed = true;
    offer = null;
    changed();
  });
  globalThis.matchMedia(STANDALONE).addEventListener("change", changed);
  return {
    ways: Stream.concat(
      Stream.sync(read),
      listen<InstallWay | null>((emit) => {
        listeners.add(emit);
        return () => {
          listeners.delete(emit);
        };
      }),
    ),
    install: Effect.suspend(() => {
      const asked = offer;
      if (asked === null) return Effect.void;
      offer = null;
      changed();
      return Effect.tryPromise({
        try: () => asked.prompt().then(() => asked.userChoice),
        catch: () => "refused" as const,
      }).pipe(
        Effect.tap(({ outcome }) =>
          Effect.sync(() => {
            installed = outcome === "accepted";
            changed();
          }),
        ),
        Effect.ignore,
      );
    }),
  };
};

export const InstallApp = Context.Reference<ReturnType<typeof watchInstall>>("panel/InstallApp", {
  defaultValue: watchInstall,
});

export const Install = Command.make("Install", {}, () =>
  Effect.flatMap(InstallApp, ({ install }) => install),
);
