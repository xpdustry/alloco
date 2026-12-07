/**
 * Tab-scoped sessionStorage drafts with schema validation and LRU eviction. Falls back to memory
 * when storage is unavailable or full. Never store secrets, tokens, or passwords.
 */
import { useEffect, useState } from "react";

import { isObject, parseJson } from "../api/wire.ts";

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface DraftFamily<T> {
  readonly family: string;
  readonly parse: (stored: unknown) => T | null;
  readonly stored?: (draft: T) => unknown;
  readonly keeps?: (draft: T) => boolean;
  readonly max?: number;
}

export interface SessionDrafts<T> {
  readonly read: (key: string) => T | null;
  readonly write: (key: string, draft: T | null) => void;
  readonly clear: () => void;
}

const sessionStore = (): DraftStorage | null => {
  try {
    return globalThis.sessionStorage;
  } catch {
    return null;
  }
};

const attempt = <A>(run: () => A, fallback: A): A => {
  try {
    return run();
  } catch {
    return fallback;
  }
};

export const sessionDrafts = <T>(
  { family, parse, stored = (draft) => draft, keeps = () => true, max }: DraftFamily<T>,
  storage: () => DraftStorage | null = sessionStore,
): SessionDrafts<T> => {
  const prefix = `alloco:draft:${family}:`;
  const index = `alloco:draft:${family}`;
  const keysIn = (store: DraftStorage): Array<string> => {
    const parsed = parseJson(store.getItem(index) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((each) => typeof each === "string") : [];
  };
  const read = (key: string) =>
    attempt(() => {
      const raw = storage()?.getItem(prefix + key) ?? null;
      return raw === null ? null : parse(parseJson(raw));
    }, null);
  const write = (key: string, draft: T | null) =>
    attempt(() => {
      const store = storage();
      if (store === null) return;
      const others = keysIn(store).filter((each) => each !== key);
      if (draft === null || !keeps(draft)) {
        store.removeItem(prefix + key);
        store.setItem(index, JSON.stringify(others));
        return;
      }
      const dropped =
        max === undefined ? [] : others.slice(0, Math.max(0, others.length - max + 1));
      for (const old of dropped) store.removeItem(prefix + old);
      store.setItem(prefix + key, JSON.stringify(stored(draft)));
      store.setItem(index, JSON.stringify([...others.slice(dropped.length), key]));
    }, undefined);
  const clear = () =>
    attempt(() => {
      const store = storage();
      if (store === null) return;
      for (const key of keysIn(store)) store.removeItem(prefix + key);
      store.removeItem(index);
    }, undefined);
  return { read, write, clear };
};

/** Default structural validator for plain-object drafts; accepts null for any leaf field. */
export const fits = <T>(initial: T, value: unknown): value is T => {
  if (isObject(initial) && !Array.isArray(initial)) {
    return (
      isObject(value) &&
      !Array.isArray(value) &&
      Object.keys(initial).every((key) => fits(initial[key], value[key]))
    );
  }
  if (value === null || initial === null) return !isObject(value);
  return typeof value === typeof initial && Array.isArray(value) === Array.isArray(initial);
};

/** sessionStorage-backed useState hook. Pass a stable initial reference (reference-equal values are not stored); clear() removes the stored entry synchronously before unmount. */
export const useSessionDraft = <T, I extends T | null>(
  drafts: SessionDrafts<T>,
  key: string | null,
  initial: I,
) => {
  const [draft, setDraft] = useState<T | I>(
    () => (key === null ? null : drafts.read(key)) ?? initial,
  );
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- mirrors the draft into sessionStorage, outside React, so a refresh or an ended session does not lose it.
  useEffect(() => {
    if (key !== null) drafts.write(key, draft === initial ? null : draft);
  }, [drafts, key, draft, initial]);
  const clear = () => {
    if (key !== null) drafts.write(key, null);
    setDraft(initial);
  };
  return [draft, setDraft, clear] as const;
};
