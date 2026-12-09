/**
 * The organisation last opened, kept in localStorage: pages without one in their path (Requests,
 * Account, Recipes, Node) keep showing it instead of falling back to the first organisation.
 */
import { useSyncExternalStore } from "react";

const KEY = "alloco:last-org";
const listeners = new Set<() => void>();

const stored = () => {
  try {
    return globalThis.localStorage.getItem(KEY);
  } catch {
    return null;
  }
};

let last: string | null | undefined;

const read = () => {
  last ??= stored();
  return last;
};

export const rememberOrg = (org: string) => {
  if (read() === org) return;
  last = org;
  try {
    globalThis.localStorage.setItem(KEY, org);
  } catch {}
  for (const notify of listeners) notify();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useLastOrg = () => useSyncExternalStore(subscribe, read);

/** The remembered organisation while the person still sees it, else the first one they see. */
export const orgOr = (
  orgs: ReadonlyArray<{ readonly id: string }> | undefined,
  last: string | null,
) => orgs?.find((org) => org.id === last)?.id ?? orgs?.[0]?.id ?? null;
