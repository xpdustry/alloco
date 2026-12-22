/** View preferences, remembered per browser under their own key. */
import { useSyncExternalStore } from "react";

/** This session's choices: they hold even when the browser refuses to save them. */
const unsaved = new Map<string, string | null>();

const stored = (key: string) => {
  const session = unsaved.get(key);
  if (session !== undefined) return session;
  try {
    return globalThis.localStorage.getItem(key);
  } catch {
    return null;
  }
};

const listeners = new Set<() => void>();

const subscribe = (change: () => void) => {
  // Another tab saved a choice: what it saved wins over this session's copy.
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

const store = (key: string, value: string | null) => {
  try {
    if (value === null) globalThis.localStorage.removeItem(key);
    else globalThis.localStorage.setItem(key, value);
    unsaved.delete(key);
  } catch {
    unsaved.set(key, value);
  }
  for (const change of listeners) change();
};

const useStored = (key: string) =>
  useSyncExternalStore(
    subscribe,
    () => stored(key),
    () => null,
  );

export const useFlag = (key: string, fallback: boolean) => {
  const value = useStored(key);
  const on = value === null ? fallback : value === "on";
  return [
    on,
    () => store(key, on ? "off" : "on"),
    (next: boolean) => store(key, next ? "on" : "off"),
  ] as const;
};

/** A length in whole pixels, or `null` until someone picks one. */
export const useSavedLength = (key: string) => {
  const value = useStored(key);
  const length = value !== null && /^\d{1,5}$/u.test(value) ? Number(value) : null;
  return [
    length,
    (next: number | null) => store(key, next === null ? null : String(Math.round(next))),
  ] as const;
};
