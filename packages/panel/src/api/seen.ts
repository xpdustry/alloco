/**
 * Branded optimistic-concurrency revision for form mutations. Screens obtain SeenRevision from
 * useEdit, usePinned, or usePinnedOrNone (enforced by alloco/seen-revision) so forms never submit
 * live data's revision at submit time.
 */
import { useState } from "react";

import { isObject } from "./wire.ts";

declare const seen: unique symbol;

export type SeenRevision = number & { readonly [seen]: true };

export type Based<B> = Omit<B, "revision"> & { readonly revision: SeenRevision };

export interface Versioned {
  readonly revision: number;
}

const isRevision = (revision: number): revision is SeenRevision =>
  Number.isSafeInteger(revision) && revision >= 0;

/** Extracts a SeenRevision for pure draft models; screens must use useEdit or usePinned instead. */
export const seenIn = (base: Versioned): SeenRevision => {
  const { revision } = base;
  if (isRevision(revision)) return revision;
  throw new RangeError(`Not a revision: ${revision}.`);
};

export const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((each, at) => same(each, b[at]));
  }
  if (!isObject(a) || !isObject(b) || Array.isArray(a) || Array.isArray(b)) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => same(a[key], b[key]));
};

interface Held<T, D> {
  readonly base: T;
  readonly value: D;
}

/**
 * Pure state transition for useEdit: untouched forms follow live data; touched forms rebase
 * silently on unrelated updates and set moved when seeded fields change. A draft back to what it
 * was made over has nothing to save and follows live data again, but only while nobody else has
 * changed what it shows: once they have, a field being typed through its old value must not jump
 * to theirs, so the draft stays held until the person loads theirs or discards their own.
 * `touched` says a draft is held, so there is something to discard, changed or not.
 */
export const editOf = <T extends Versioned, D>(
  live: T,
  seed: (base: T) => D,
  held: Held<T, D> | null,
) => {
  if (held === null) return { base: live, value: seed(live), touched: false, moved: false };
  const newer = live.revision > held.base.revision;
  const base = newer && same(seed(live), seed(held.base)) ? live : held.base;
  const moved = live.revision > base.revision;
  if (!moved && same(held.value, seed(base))) {
    return { base, value: seed(base), touched: false, moved: false };
  }
  return { base, value: held.value, touched: true, moved };
};

/**
 * Tracks a form draft and its SeenRevision against live data (see editOf). `touched` says a draft
 * is held: a way to let it go, such as Discard, stays open while it is, changed or not.
 */
export const useEdit = <T extends Versioned, D>(live: T, seed: (base: T) => D) => {
  const [held, setHeld] = useState<Held<T, D> | null>(null);
  const edit = editOf(live, seed, held);
  // Let go of at once, so a change someone makes later is not taken for one under a draft.
  const hold = (base: T, value: D) =>
    setHeld(live.revision <= base.revision && same(value, seed(base)) ? null : { base, value });
  return {
    ...edit,
    revision: seenIn(edit.base),
    set: (value: D) => hold(edit.base, value),
    /** Takes `live` as the base, with `value` made from the draft on it: `moved` clears. */
    rebase: (value: D) => hold(live, value),
    restart: () => setHeld(null),
  };
};

/** Like usePinned for resources that may not exist yet (revision is null until loaded). */
export const usePinnedOrNone = <T extends Versioned>(live: T | null) => {
  const [base, setBase] = useState(live);
  return { base, revision: base === null ? null : seenIn(base), rebase: setBase };
};

/** Pins live data when a confirmation opens so concurrent changes trigger 409 stale_revision; call rebase to accept newer data. */
export const usePinned = <T extends Versioned>(live: T) => {
  const [base, setBase] = useState(live);
  return {
    base,
    revision: seenIn(base),
    moved: live.revision > base.revision,
    rebase: setBase,
  };
};
