import { useSyncExternalStore } from "react";

/**
 * Which chrome the panel wears: the phone's stack and dock, or the desktop sidebar. public/boot.js
 * picks it on `<html data-shell>` before first paint and keeps it current, so CSS (`phone:`, `desk:`)
 * and React read the same answer. It changes chrome only: screens keep their tree position, so a
 * draft survives a rotation or a resize. Target sizes follow the pointer, not the shell.
 */
export type Shell = "phone" | "desktop";

const root = () => document.documentElement;

const read = (): Shell => (root().dataset["shell"] === "phone" ? "phone" : "desktop");

// One observer for every component that asks, rather than one each.
const listeners = new Set<() => void>();
let observer: MutationObserver | undefined;

const subscribe = (onChange: () => void) => {
  listeners.add(onChange);
  if (observer === undefined) {
    observer = new MutationObserver(() => {
      for (const notify of listeners) notify();
    });
    observer.observe(root(), { attributes: true, attributeFilter: ["data-shell"] });
  }
  return () => {
    listeners.delete(onChange);
    if (listeners.size > 0) return;
    observer?.disconnect();
    observer = undefined;
  };
};

export const useShell = (): Shell => useSyncExternalStore(subscribe, read);
