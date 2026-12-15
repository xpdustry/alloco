/** On/off view preferences, remembered per browser under their own key. */
import { useSyncExternalStore } from "react";

/** This session's toggles: they hold even when the browser refuses to save them. */
const unsaved = new Map<string, boolean>();

const stored = (key: string, fallback: boolean) => {
  const session = unsaved.get(key);
  if (session !== undefined) return session;
  try {
    const value = globalThis.localStorage.getItem(key);
    return value === null ? fallback : value === "on";
  } catch {
    return fallback;
  }
};

const listeners = new Set<() => void>();

const subscribe = (change: () => void) => {
  // Another tab saved a toggle: what it saved wins over this session's copy.
  const synced = (event: StorageEvent) => {
    if (event.key === null) unsaved.clear();
    else unsaved.delete(event.key);
    change();
  };
  listeners.add(change);
  globalThis.addEventListener("storage", synced);
  return () => {
    listeners.delete(change);
    globalThis.removeEventListener("storage", synced);
  };
};

const store = (key: string, on: boolean) => {
  try {
    globalThis.localStorage.setItem(key, on ? "on" : "off");
    unsaved.delete(key);
  } catch {
    unsaved.set(key, on);
  }
  for (const change of listeners) change();
};

export const useFlag = (key: string, fallback: boolean) => {
  const on = useSyncExternalStore(
    subscribe,
    () => stored(key, fallback),
    () => fallback,
  );
  return [on, () => store(key, !on)] as const;
};
