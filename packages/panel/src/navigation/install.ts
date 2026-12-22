import { useSyncExternalStore } from "react";

/** Chromium's install offer, kept until someone asks for it from the menu. */
interface InstallPrompt extends Event {
  readonly prompt: () => Promise<void>;
  readonly userChoice: Promise<{ readonly outcome: "accepted" | "dismissed" }>;
}

/** How this browser installs the panel, or `null` where it cannot or already has. */
type Install =
  | { readonly kind: "prompt"; readonly install: () => void }
  /** iOS has no install API: Share, then Add to Home Screen. */
  | { readonly kind: "ios" }
  | null;

let offer: InstallPrompt | null = null;
let installed = false;
const listeners = new Set<() => void>();
const changed = () => {
  for (const listener of listeners) listener();
};

const standalone = () =>
  globalThis.matchMedia?.("(display-mode: standalone)").matches === true ||
  // iOS before it knew display-mode.
  ("standalone" in navigator && navigator.standalone === true);

const isInstallPrompt = (event: Event): event is InstallPrompt =>
  "prompt" in event && typeof event.prompt === "function";

/** An iPhone or iPad, which reports itself as a Mac with a touchscreen. */
const ios = () =>
  /iPhone|iPad|iPod/u.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

const install = () => {
  const asked = offer;
  if (asked === null) return;
  // An offer is good for one prompt.
  offer = null;
  changed();
  // A prompt the browser turns down (its gesture gone stale) leaves nothing to do but wait for the next offer.
  void asked.prompt().catch(() => undefined);
  void asked.userChoice.then(
    ({ outcome }) => {
      if (outcome === "accepted") installed = true;
      changed();
    },
    () => undefined,
  );
};

let current: Install = null;
const read = (): Install => {
  const next: Install =
    installed || standalone()
      ? null
      : offer !== null
        ? { kind: "prompt", install }
        : ios()
          ? { kind: "ios" }
          : null;
  if (next?.kind !== current?.kind) current = next;
  return current;
};

/**
 * Keeps the browser's install offer for the menu's "Install app" instead of its own banner. Run
 * before the app renders: Chromium may offer it as soon as the page loads.
 */
export const watchInstall = () => {
  globalThis.addEventListener("beforeinstallprompt", (event) => {
    if (!isInstallPrompt(event)) return;
    event.preventDefault();
    // Offered again: whatever was installed has been removed since.
    installed = false;
    offer = event;
    changed();
  });
  globalThis.addEventListener("appinstalled", () => {
    installed = true;
    offer = null;
    changed();
  });
  globalThis.matchMedia?.("(display-mode: standalone)").addEventListener("change", changed);
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** What the menu's "Install app" does here, or `null` to leave it out. */
export const useInstall = () => useSyncExternalStore(subscribe, read, () => null);
