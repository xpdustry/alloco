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

const subscribe = (onChange: () => void) => {
  const observer = new MutationObserver(onChange);
  observer.observe(root(), { attributes: true, attributeFilter: ["data-shell"] });
  return () => observer.disconnect();
};

export const useShell = (): Shell => useSyncExternalStore(subscribe, read);
