/**
 * Keeps cached reads at or past the events aimed at them. Every snapshot the node answers carries
 * the `cursor` it was read at, in the same transaction as its data, and every committed event's id
 * comes from that same sequence. So whether a read already holds an event is a comparison, never a
 * guess about timing: an event re-reads the queries it is aimed at whose data is behind it, without
 * cancelling any fetch in flight, and a read that lands still behind is read once more.
 *
 * Aiming at too many queries costs requests; it can never leave a stale screen.
 */
import type { Query, QueryClient, QueryFilters } from "@tanstack/react-query";

import { isObject } from "./wire.ts";

interface Place {
  readonly epoch: string;
  readonly seq: number;
}

const CURSOR = /^(?<epoch>[0-9a-z]+):(?<seq>\d+)$/u;

const placeOf = (cursor: string): Place => {
  const split = cursor.lastIndexOf(":");
  return { epoch: cursor.slice(0, split), seq: Number(cursor.slice(split + 1)) };
};

/**
 * The oldest cursor a query's data was read at: a list's pages are read one after another, each
 * at its own moment, and Load more appends a page to older ones, so every page counts.
 */
export const cursorOf = (data: unknown): string | undefined => {
  if (!isObject(data)) return undefined;
  // Anything but a node's cursor cannot be ordered, so it counts as none.
  if (typeof data["cursor"] === "string")
    return CURSOR.test(data["cursor"]) ? data["cursor"] : undefined;
  const pages = data["pages"];
  if (!Array.isArray(pages)) return undefined;
  let oldest: { readonly cursor: string; readonly seq: number } | undefined;
  for (const page of pages) {
    const cursor = cursorOf(page);
    // A page without a cursor leaves the whole list unknown.
    if (cursor === undefined) return undefined;
    const { seq } = placeOf(cursor);
    if (oldest === undefined || seq < oldest.seq) oldest = { cursor, seq };
  }
  return oldest?.cursor;
};

/**
 * Whether a read at `cursor` predates the event at `after`. Cursors of another boot cannot be
 * ordered: cached data is then taken as older (`strict`), a read landing now as newer.
 */
export const readBefore = (cursor: string, after: string, strict: boolean) => {
  const read = placeOf(cursor);
  const event = placeOf(after);
  return read.epoch === event.epoch ? read.seq < event.seq : strict;
};

interface Wanted {
  /** The newest event aimed at the query, or undefined if only aims without one are pending. */
  at: string | undefined;
  /** Aimed without an event, as after a reset: only timing can tell the read apart. */
  blind: boolean;
  /** A fetch was in flight when last aimed at, so its answer may predate the aim. */
  midFetch: boolean;
  /** A whole read already followed up since the last aim: a second one behind is the node's word. */
  followed: boolean;
}

/** The later of two events; of two boots, the one heard last. */
const newer = (at: string, than: string | undefined) =>
  than !== undefined && placeOf(at).epoch === placeOf(than).epoch && readBefore(at, than, false)
    ? than
    : at;

interface Follower {
  readonly wanted: Map<Query, Wanted>;
  stop: (() => void) | undefined;
}

const followers = new WeakMap<QueryClient, Follower>();

const reread = (client: QueryClient, queries: ReadonlySet<Query>) => {
  if (queries.size === 0) return;
  // Never cancel: the read in flight lands, and is followed up if it lands behind.
  void client.invalidateQueries(
    { predicate: (query) => queries.has(query) },
    { cancelRefetch: false },
  );
};

/**
 * Whether the read that just landed may still miss what the query was aimed at. Without a cursor,
 * only timing tells: a fetch that left before the aim, or a page added to pages that may predate it.
 */
const stillBehind = (query: Query, wanted: Wanted, paged: boolean) => {
  const cursor = cursorOf(query.state.data);
  const early = wanted.midFetch || paged;
  if (wanted.blind && early) return true;
  if (wanted.at === undefined) return false;
  return cursor === undefined ? early : readBefore(cursor, wanted.at, false);
};

const followerOf = (client: QueryClient): Follower => {
  const known = followers.get(client);
  if (known !== undefined) return known;
  const follower: Follower = { wanted: new Map(), stop: undefined };
  followers.set(client, follower);
  return follower;
};

const settle = (follower: Follower, query: Query) => {
  follower.wanted.delete(query);
  if (follower.wanted.size > 0) return;
  follower.stop?.();
  follower.stop = undefined;
};

const listen = (client: QueryClient, follower: Follower) => {
  if (follower.stop !== undefined) return;
  follower.stop = client.getQueryCache().subscribe((event) => {
    const wanted = follower.wanted.get(event.query);
    if (wanted === undefined) return;
    if (event.type === "removed") return settle(follower, event.query);
    if (event.type !== "updated") return;
    const { action } = event;
    if (action.type === "error") wanted.midFetch = false;
    // A write from a mutation's answer is not a read: the fetch it may sit on lands later.
    if (action.type !== "success" || action.manual === true) return;
    const paged = event.query.state.fetchMeta?.fetchMore !== undefined;
    if (!stillBehind(event.query, wanted, paged)) return settle(follower, event.query);
    // Load more appended a page to the pages already held: read them all again, once it is in.
    if (!paged && wanted.followed) return settle(follower, event.query);
    if (!paged) wanted.followed = true;
    wanted.midFetch = false;
    reread(client, new Set([event.query]));
  });
};

/**
 * Re-reads the queries matching `filters` whose data predates the event at `at`, and follows each
 * until a read lands at or past it. Without `at` (a reset, a reconnect), every match is read again,
 * and a fetch already in flight is followed by one more.
 */
export const aim = (client: QueryClient, filters: QueryFilters, event: string | null) => {
  // An id that is no node's cursor cannot be ordered: aim as if there were none.
  const at = event !== null && CURSOR.test(event) ? event : null;
  const follower = followerOf(client);
  const behind = new Set<Query>();
  for (const query of client.getQueryCache().findAll(filters)) {
    const cursor = cursorOf(query.state.data);
    if (at !== null && cursor !== undefined && !readBefore(cursor, at, true)) continue;
    const wanted = follower.wanted.get(query);
    const fetching = query.state.fetchStatus !== "idle";
    follower.wanted.set(query, {
      at: at === null ? wanted?.at : newer(at, wanted?.at),
      blind: at === null || (wanted?.blind ?? false),
      midFetch: fetching || (wanted?.midFetch ?? false),
      followed: false,
    });
    behind.add(query);
  }
  if (follower.wanted.size > 0) listen(client, follower);
  reread(client, behind);
};
