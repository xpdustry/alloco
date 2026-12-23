/**
 * Keeps cached reads at or past the events aimed at them. Every snapshot the node answers carries
 * the `cursor` it was read at, in the same transaction as its data, and every committed event's id
 * comes from that same sequence. So whether a read already holds an event is a comparison, never a
 * guess about timing: an event re-reads the queries it is aimed at whose data is behind it, without
 * cancelling any fetch in flight, and a read that lands still behind is read once more.
 *
 * Aiming at too many queries costs requests; it can never leave a stale screen.
 */
import {
  partialMatchKey,
  type Query,
  type QueryClient,
  type QueryFilters,
  type QueryKey,
} from "@tanstack/react-query";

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
  /** Aimed without an event, as after a reset or a change made here: only timing can tell. */
  blind: boolean;
  /** A fetch was in flight at an aim without an event: its answer may predate it. */
  blindEarly: boolean;
  /** A fetch was in flight at an aim with an event: without a cursor, its answer may predate it. */
  eventEarly: boolean;
  /** A whole read already followed up since the last aim: a second one behind is the node's word. */
  followed: boolean;
}

/** The later of two events; of two boots, the one heard last. */
const newer = (at: string, than: string | undefined) =>
  than !== undefined && placeOf(at).epoch === placeOf(than).epoch && readBefore(at, than, false)
    ? than
    : at;

/**
 * How often a query events keep behind is read. After a quiet spell its first few events are read
 * at once (`BURST`: a start's "starting" and "running"); while events keep coming, one read per
 * spell, at its end, carries everything that came in it. A node busy with backups changes something
 * every few milliseconds: reading each change read the same list a hundred times a second.
 */
export const SPELL_MS = 500;
const BURST = 3;

interface Follower {
  readonly wanted: Map<Query, Wanted>;
  /** A read waiting for the end of its query's spell. */
  readonly due: Map<Query, ReturnType<typeof setTimeout>>;
  stop: (() => void) | undefined;
}

/** The reads each query may still start at once, as of `at`, a monotonic time; kept past settling. */
const allowance = new WeakMap<Query, { readonly reads: number; readonly at: number }>();

/** A token bucket: `BURST` reads, refilled one per spell. */
const allowanceOf = (query: Query, now: number) => {
  const last = allowance.get(query);
  return last === undefined ? BURST : Math.min(BURST, last.reads + (now - last.at) / SPELL_MS);
};

const followers = new WeakMap<QueryClient, Follower>();

const reread = (client: QueryClient, queries: ReadonlySet<Query>) =>
  queries.size === 0
    ? Promise.resolve()
    : // Never cancel: the read in flight lands, and is followed up if it lands behind.
      client.invalidateQueries(
        { predicate: (query) => queries.has(query) },
        { cancelRefetch: false },
      );

/**
 * Whether the read that just landed may still miss what the query was aimed at. Without a cursor,
 * only timing tells: a fetch that left before the aim, or a page added to pages that may predate it.
 */
const stillBehind = (query: Query, wanted: Wanted, paged: boolean) => {
  if (wanted.blind && (wanted.blindEarly || paged)) return true;
  if (wanted.at === undefined) return false;
  const cursor = cursorOf(query.state.data);
  return cursor === undefined ? wanted.eventEarly || paged : readBefore(cursor, wanted.at, false);
};

const followerOf = (client: QueryClient): Follower => {
  const known = followers.get(client);
  if (known !== undefined) return known;
  const follower: Follower = { wanted: new Map(), due: new Map(), stop: undefined };
  followers.set(client, follower);
  return follower;
};

const settle = (follower: Follower, query: Query) => {
  follower.wanted.delete(query);
  clearTimeout(follower.due.get(query));
  follower.due.delete(query);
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
    // A fetch cut short as its last screen left puts the data back as it was before: what was
    // aimed is still owed, so it reads again now, or when it next shows.
    if (action.type === "setState" && event.query.state.fetchStatus === "idle") {
      return void reread(client, new Set([event.query]));
    }
    if (action.type === "error") {
      // A failure read before the aim, such as a 404 for a folder made meanwhile, may predate
      // it: read once more, and take the next failure as the node's word.
      const early = wanted.blindEarly || wanted.eventEarly;
      Object.assign(wanted, { blindEarly: false, eventEarly: false });
      if (early) void reread(client, new Set([event.query]));
      return;
    }
    // A write from a mutation's answer is not a read: the fetch it may sit on lands later.
    if (action.type !== "success" || action.manual === true) return;
    const paged = event.query.state.fetchMeta?.fetchMore !== undefined;
    if (!stillBehind(event.query, wanted, paged)) return settle(follower, event.query);
    // Load more appended a page to the pages already held: read them all again, once it is in.
    if (!paged && wanted.followed) return settle(follower, event.query);
    if (!paged) wanted.followed = true;
    Object.assign(wanted, { blindEarly: false, eventEarly: false });
    if (wanted.blind) void reread(client, new Set([event.query]));
    else pace(client, follower, event.query);
  });
};

/**
 * Reads `query` again for the events it is behind: at once after a quiet spell, else once at the
 * spell's end, when it reads whatever came meanwhile. A read in flight is left to land: its landing
 * paces the next one.
 */
const pace = (client: QueryClient, follower: Follower, query: Query) => {
  if (follower.due.has(query) || query.state.fetchStatus !== "idle") return;
  const reads = allowanceOf(query, performance.now());
  const start = () => {
    follower.due.delete(query);
    if (!follower.wanted.has(query)) return;
    const now = performance.now();
    allowance.set(query, { reads: allowanceOf(query, now) - 1, at: now });
    void reread(client, new Set([query]));
  };
  if (reads >= 1) return start();
  follower.due.set(query, setTimeout(start, (1 - reads) * SPELL_MS));
};

/**
 * Settles once `query`, being read now, has landed a read that left after now: the one it is
 * followed by, or the one out now if none follows. A screen that left it settles it too.
 */
const nextRead = (client: QueryClient, query: Query) =>
  new Promise<void>((resolve) => {
    let later = false;
    const stop = client.getQueryCache().subscribe((event) => {
      if (event.query !== query) return;
      if (event.type === "removed") return done();
      if (event.type !== "updated") return;
      const { action } = event;
      if (action.type === "fetch") later = true;
      else if (action.type === "setState") {
        if (query.state.fetchStatus === "idle") done();
      } else if (action.type === "error" || (action.type === "success" && !action.manual)) {
        // The read its follow-up starts from inside this very landing is still out.
        if (query.state.fetchStatus !== "idle") later = true;
        else if (later) done();
        else queueMicrotask(() => !later && query.state.fetchStatus === "idle" && done());
      }
    });
    const done = () => {
      stop();
      resolve();
    };
  });

/** What a query is owed once aimed at `at`, on top of what it was owed already. */
const owed = (wanted: Wanted | undefined, at: string | null, fetching: boolean): Wanted => ({
  at: at === null ? wanted?.at : newer(at, wanted?.at),
  blind: at === null || (wanted?.blind ?? false),
  blindEarly: (at === null && fetching) || (wanted?.blindEarly ?? false),
  eventEarly: (at !== null && fetching) || (wanted?.eventEarly ?? false),
  followed: false,
});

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
  const paced: Array<Query> = [];
  const out: Array<Query> = [];
  for (const query of client.getQueryCache().findAll(filters)) {
    const cursor = cursorOf(query.state.data);
    if (at !== null && cursor !== undefined && !readBefore(cursor, at, true)) continue;
    const fetching = query.state.fetchStatus !== "idle";
    if (at === null && fetching) out.push(query);
    follower.wanted.set(query, owed(follower.wanted.get(query), at, fetching));
    // An event's read on screen is paced; one off screen is only marked, for when it shows.
    if (at !== null && query.isActive()) paced.push(query);
    else behind.add(query);
  }
  if (follower.wanted.size > 0) listen(client, follower);
  for (const query of paced) pace(client, follower, query);
  // Without an event, a change made here: its caller may look for it in what lands next, so it
  // waits for a read that left after it, not for the one already out.
  const following = out.map((query) => nextRead(client, query));
  return Promise.all([reread(client, behind), ...following]).then(() => undefined);
};

/** `aim` at every query under any of `families`, each matched once. */
export const aimAt = (
  client: QueryClient,
  families: ReadonlyArray<QueryKey>,
  event: string | null,
) =>
  aim(
    client,
    { predicate: (query) => families.some((family) => partialMatchKey(query.queryKey, family)) },
    event,
  );
