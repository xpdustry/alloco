import { useSyncExternalStore } from "react";

const PREFIX = "alloco_pins_";
const keyOf = (list: string) => PREFIX + list;
const listeners = new Set<() => void>();
const cache = new Map<string, ReadonlyArray<string>>();

const parse = (raw: string | null): ReadonlyArray<string> => {
  try {
    const value: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(value) ? value.filter((each) => typeof each === "string") : [];
  } catch {
    return [];
  }
};

const stored = (list: string) => {
  try {
    return globalThis.localStorage.getItem(keyOf(list));
  } catch {
    return null;
  }
};

const store = (list: string, pins: ReadonlyArray<string>) => {
  try {
    globalThis.localStorage.setItem(keyOf(list), JSON.stringify(pins));
  } catch {}
};

const read = (list: string) => {
  const known = cache.get(list);
  if (known !== undefined) return known;
  const pins = parse(stored(list));
  cache.set(list, pins);
  return pins;
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    // storage event sets key to null when another tab calls localStorage.clear().
    if (event.key !== null && !event.key.startsWith(PREFIX)) return;
    cache.clear();
    listener();
  };
  globalThis.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    globalThis.removeEventListener("storage", onStorage);
  };
};

export const usePins = (list: string) => useSyncExternalStore(subscribe, () => read(list));

export const togglePin = (list: string, item: string) => {
  const pins = read(list);
  const next = pins.includes(item) ? pins.filter((each) => each !== item) : [...pins, item];
  cache.set(list, next);
  store(list, next);
  for (const notify of listeners) notify();
};

/** Pinned items first, in the order they were pinned, then the rest as listed. */
export const pinnedFirst = <T>(
  items: ReadonlyArray<T>,
  pins: ReadonlyArray<string>,
  idOf: (item: T) => string,
): ReadonlyArray<T> => [
  ...pins.flatMap((pin) => items.filter((item) => idOf(item) === pin)),
  ...items.filter((item) => !pins.includes(idOf(item))),
];
