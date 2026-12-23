/**
 * Scoped SSE event stream (GET /v1/events). Opens after the initial snapshot's cursor and relies on
 * Last-Event-ID for reconnects. Invalidates affected TanStack Query families per event type; a
 * reset event refetches all snapshots or reloads the page on build mismatch.
 *
 * Cursor floor invariant: any cached or arriving snapshot older than the stream's opening cursor is
 * refetched so events between snapshot read and stream open are never missed.
 */
import {
  hashKey,
  useQueryClient,
  type Query,
  type QueryClient,
  type QueryFilters,
  type QueryKey,
} from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";

import { toast } from "../ui/Toaster.tsx";
import { STALE_MS } from "../units/freshness.ts";
import { eyesOf } from "./auth.ts";
import { type BuildWatch, pageBuild } from "./build.ts";
import type { Schemas } from "./client.ts";
import { keys, roots } from "./keys.ts";
import { refused } from "./problem.ts";
import { isObject, parseJson, typeOf } from "./wire.ts";

type Event = Schemas["Event"];
type Sample = Schemas["MetricSample"];

const RESOURCE_ROOTS: Readonly<Record<Schemas["ResourceKind"], ReadonlyArray<QueryKey>>> = {
  organisation: [roots.orgs, roots.orgUsage, roots.units],
  project: [roots.projects, roots.units],
  // Managed files, key patches, and mounts are unit configuration, so changes emit a unit event; so
  // does a run once it knows where its saved logs start.
  unit: [roots.units, roots.managedFiles, roots.keyPatches, roots.volumes, roots.runs],
  // A port's direct domains follow it when it moves, and go when it is unpublished.
  port: [roots.ports, roots.domains, roots.units],
  variables: [roots.units],
  recipe: [roots.recipes],
  node_health: [keys.nodeHealth],
  volume: [roots.volumes, roots.volumeUsage, roots.orgUsage],
  integration: [roots.integrations],
  backup_policy: [roots.policies, roots.volumes],
  build: [roots.builds],
  domain: [roots.domains, roots.units],
  pins: [roots.pins],
};

const DELETED_ROOTS = new Map<string, QueryKey>([
  ["org", roots.orgs],
  ["prj", roots.projects],
  ["unt", roots.units],
  ["vol", roots.volumes],
  ["bak", roots.backups],
  ["bpl", roots.policies],
  ["bld", roots.builds],
  ["dom", roots.domains],
  ["int", roots.integrations],
  ["prt", roots.ports],
  ["rcp", roots.recipes],
  ["mfl", roots.managedFiles],
  ["op", roots.operations],
  ["tok", keys.tokens],
]);

const SAMPLE_WINDOW = 1800;

const HISTORY = 24;
const NO_HISTORY: ReadonlyArray<Sample> = [];

/** Keeps the last `HISTORY` samples of one run: a new run starts over, and a replayed or older sample is dropped. */
export const appendSample = (
  history: ReadonlyArray<Sample>,
  sample: Sample,
): ReadonlyArray<Sample> => {
  const last = history.at(-1);
  if (last === undefined || last.runId !== sample.runId) return [sample];
  if (Date.parse(sample.sampledAt) <= Date.parse(last.sampledAt)) return history;
  return [...history.slice(1 - HISTORY), sample];
};

/** Replaced immutably on each flush so multi-server aggregations read a consistent snapshot. */
let latest: ReadonlyMap<string, Sample> = new Map();
let histories: ReadonlyMap<string, ReadonlyArray<Sample>> = new Map();
const latestListeners = new Set<() => void>();
const unitListeners = new Map<string, Set<() => void>>();

const expiries = new Map<string, ReturnType<typeof setTimeout>>();

const notifyUnits = (units: Iterable<string>) => {
  const notified = new Set<() => void>();
  for (const unit of units) {
    const listeners = unitListeners.get(unit);
    if (listeners === undefined) continue;
    for (const notify of listeners) {
      if (notified.has(notify)) continue;
      notified.add(notify);
      notify();
    }
  }
  for (const notify of latestListeners) {
    if (!notified.has(notify)) notify();
  }
};

// Expire the live views together, using arrival time so clock skew cannot hide fresh readings.
// The unit's historical metrics remain in the query cache.
const expireSample = (unit: string) => {
  expiries.delete(unit);
  if (!latest.has(unit) && !histories.has(unit)) return;
  const remaining = new Map(latest);
  const runs = new Map(histories);
  remaining.delete(unit);
  runs.delete(unit);
  latest = remaining;
  histories = runs;
  notifyUnits([unit]);
};

interface PendingUnit {
  client: QueryClient;
  readonly samples: Array<Sample>;
}

/** Coalesces one server-side 2 s sampling burst across all units into a single store update. */
const METRICS_BATCH_MS = 250;
const pending = new Map<string, PendingUnit>();
let batchTimer: ReturnType<typeof setTimeout> | undefined;

const mergeMetricsSamples = (
  existing: ReadonlyArray<Sample>,
  incoming: ReadonlyArray<Sample>,
): ReadonlyArray<Sample> => {
  const last = existing.at(-1);
  const cutoff = last === undefined ? Number.NEGATIVE_INFINITY : Date.parse(last.sampledAt);
  const fresh = incoming.filter((sample) => Date.parse(sample.sampledAt) > cutoff);
  return fresh.length === 0 ? existing : [...existing, ...fresh].slice(-SAMPLE_WINDOW);
};

const commitSamples = (entries: ReadonlyArray<readonly [string, PendingUnit]>) => {
  let nextLatest: Map<string, Sample> | undefined;
  let nextHistories: Map<string, ReadonlyArray<Sample>> | undefined;
  const changed: Array<string> = [];

  for (const [unit, { client, samples }] of entries) {
    const previous = histories.get(unit) ?? NO_HISTORY;
    let next = previous;
    const accepted: Array<Sample> = [];
    for (const sample of samples) {
      const updated = appendSample(next, sample);
      if (updated === next) continue;
      next = updated;
      accepted.push(sample);
    }
    if (accepted.length === 0) continue;
    const newest = accepted.at(-1);
    if (newest === undefined) continue;
    clearTimeout(expiries.get(unit));
    expiries.set(
      unit,
      setTimeout(() => expireSample(unit), STALE_MS),
    );
    nextLatest ??= new Map(latest);
    nextHistories ??= new Map(histories);
    nextLatest.set(unit, newest);
    nextHistories.set(unit, next);
    changed.push(unit);
    client.setQueryData(keys.metrics(unit), (old: Schemas["UnitMetricsSnapshot"] | undefined) => {
      if (old === undefined) return old;
      const merged = mergeMetricsSamples(old.metrics.samples, accepted);
      return merged === old.metrics.samples
        ? old
        : { ...old, metrics: { ...old.metrics, samples: merged } };
    });
  }

  if (nextLatest === undefined || nextHistories === undefined) return;
  latest = nextLatest;
  histories = nextHistories;
  notifyUnits(changed);
};

const flushPending = () => {
  batchTimer = undefined;
  if (pending.size === 0) return;
  const entries = [...pending.entries()];
  pending.clear();
  commitSamples(entries);
};

const enqueueSample = (client: QueryClient, unit: string, sample: Sample) => {
  let entry = pending.get(unit);
  if (entry === undefined) {
    entry = { client, samples: [sample] };
    pending.set(unit, entry);
  } else {
    entry.client = client;
    entry.samples.push(sample);
    if (entry.samples.length > HISTORY) entry.samples.splice(0, entry.samples.length - HISTORY);
  }
  if (batchTimer === undefined) batchTimer = setTimeout(flushPending, METRICS_BATCH_MS);
};

const pushSample = (client: QueryClient, unit: string, sample: Sample) =>
  commitSamples([[unit, { client, samples: [sample] }]]);

/** A list loading its next page: refreshing it now would cancel that page and lose the click. */
const paging = (query: Query) =>
  query.state.fetchStatus === "fetching" && query.state.fetchMeta?.fetchMore !== undefined;

const trailing = new WeakSet<Query>();

/** Lets the fetch in flight (a page, a refetch) land, then refreshes once for whatever came in meanwhile. */
const afterFetch = (client: QueryClient, query: Query) => {
  if (trailing.has(query)) return;
  trailing.add(query);
  const stop = client.getQueryCache().subscribe((event) => {
    if (event.query !== query) return;
    // A query gone mid-fetch (sign-out) never lands, so nothing is left to refresh.
    if (event.type !== "removed" && query.state.fetchStatus === "fetching") return;
    stop();
    trailing.delete(query);
    if (event.type !== "removed") reread(client, { queryKey: query.queryKey, exact: true });
  });
};

/**
 * Invalidates, then watches the refetches it starts: Load more cuts one short to read its page,
 * which would keep the stale first page, so every page is read again once that page lands.
 */
const reread = (client: QueryClient, filters: QueryFilters) => {
  const asked = client.getQueryCache().findAll(filters);
  void client.invalidateQueries(filters);
  const watched = new Set(asked.filter((query) => query.state.fetchStatus === "fetching"));
  if (watched.size === 0) return;
  const stop = client.getQueryCache().subscribe(({ query, type }) => {
    if (!watched.has(query)) return;
    if (type !== "removed" && paging(query)) afterFetch(client, query);
    else if (type !== "removed" && query.state.fetchStatus === "fetching") return;
    watched.delete(query);
    if (watched.size === 0) stop();
  });
};

/** Cancels in-flight initial loads before invalidating; otherwise TanStack Query reuses the stale in-flight fetch and clears the invalidation. */
const refresh = (client: QueryClient, filters: QueryFilters = {}) => {
  for (const query of client.getQueryCache().findAll(filters)) {
    if (paging(query)) afterFetch(client, query);
    else if (query.state.fetchStatus === "fetching" && query.state.data === undefined) {
      void query.cancel({ silent: true });
    }
  }
  reread(client, {
    ...filters,
    predicate: (query) => !paging(query) && (filters.predicate?.(query) ?? true),
  });
};

/**
 * Spaces each family's refreshes `REFRESH_GAP_MS` apart. A burst of events (a reconcile starting
 * many servers) otherwise cancels, every time, the refetch the event before it started: one burst
 * of 8 restarts aborted 279 of 288 unit list reads on the home page. The first event refreshes at
 * once; the rest of the burst folds into one more refresh once the gap ends, which lets the
 * fetches the first one started land rather than cancel them.
 */
const REFRESH_GAP_MS = 100;
const gaps = new WeakMap<QueryClient, Map<string, { queued: boolean }>>();

const refreshLanded = (client: QueryClient, queryKey: QueryKey) => {
  for (const query of client.getQueryCache().findAll({ queryKey, fetchStatus: "fetching" })) {
    afterFetch(client, query);
  }
  reread(client, { queryKey, predicate: (query) => query.state.fetchStatus !== "fetching" });
};

const refreshSpaced = (client: QueryClient, queryKey: QueryKey, landed = false) => {
  let open = gaps.get(client);
  if (open === undefined) gaps.set(client, (open = new Map()));
  const hash = hashKey(queryKey);
  const gap = open.get(hash);
  if (gap !== undefined) {
    gap.queued = true;
    return;
  }
  open.set(hash, { queued: false });
  if (landed) refreshLanded(client, queryKey);
  else refresh(client, { queryKey });
  setTimeout(() => {
    const ended = open.get(hash);
    open.delete(hash);
    if (ended?.queued === true) refreshSpaced(client, queryKey, true);
  }, REFRESH_GAP_MS);
};

const invalidate = (client: QueryClient, families: ReadonlyArray<QueryKey>) => {
  for (const queryKey of families) refreshSpaced(client, queryKey);
};

/** Invalidates all queries including capability checks, cancelling in-flight fetches so older results cannot land. */
const refetchAll = (client: QueryClient) => refresh(client);

/**
 * Rights may have changed because the session now sees the node as someone else: who that is lands
 * first, so nothing is read again for a person the tab no longer shows.
 */
const rightsChanged = (client: QueryClient) => {
  const me = client.getQueryCache().find({ queryKey: keys.me, exact: true });
  const before = client.getQueryData<Schemas["Me"] | null>(keys.me);
  // Its first read may predate the change: refreshing cancels it.
  if (me === undefined || before === undefined) return refetchAll(client);
  void client.refetchQueries({ queryKey: keys.me, exact: true }).then(() => {
    const after = client.getQueryData<Schemas["Me"] | null>(keys.me);
    // Someone else now: what the one before read is gone, and the new screen reads its own.
    if (before && after && eyesOf(before) !== eyesOf(after)) return;
    refresh(client, { predicate: (query) => query !== me });
  });
};

const mentions = (id: string) => (query: Query) => query.queryKey.includes(id);

/** Refetches active queries that failed transiently (status 0 or 5xx); leaves 4xx refusals untouched. */
const refetchFailed = (client: QueryClient) =>
  void client.refetchQueries({
    type: "active",
    predicate: (query) =>
      query.state.status === "error" &&
      query.state.fetchStatus === "idle" &&
      !refused(query.state.error),
  });

/** Refetches active queries for a deleted resource so open screens see 404, removes inactive ones, and refreshes family lists. */
const forget = (client: QueryClient, id: string | null) => {
  if (id === null) {
    refetchAll(client);
    return;
  }
  refresh(client, { predicate: mentions(id) });
  client.removeQueries({
    predicate: (query) => mentions(id)(query) && query.getObserversCount() === 0,
  });
  const root = DELETED_ROOTS.get(id.slice(0, id.indexOf("_")));
  if (root === roots.domains || root === roots.ports) invalidate(client, [root, roots.units]);
  else if (root !== undefined) invalidate(client, [root]);
  else refetchAll(client);
};

const placeOf = (cursor: string) => {
  const split = cursor.lastIndexOf(":");
  return { epoch: cursor.slice(0, split), seq: Number(cursor.slice(split + 1)) };
};

export const cursorOf = (data: unknown): string | undefined => {
  if (!isObject(data)) return undefined;
  if (typeof data["cursor"] === "string") return data["cursor"];
  const pages = data["pages"];
  return Array.isArray(pages) ? cursorOf(pages[0]) : undefined;
};

export const readBefore = (cursor: string, after: string, strict: boolean) => {
  const read = placeOf(cursor);
  const floor = placeOf(after);
  return read.epoch === floor.epoch ? read.seq < floor.seq : strict;
};

/** Refetches cached or arriving snapshots older than the stream's after cursor so no events are missed. */
const floor = (client: QueryClient, after: string) => {
  const older = (query: Query, strict: boolean) => {
    const cursor = cursorOf(query.state.data);
    return cursor !== undefined && readBefore(cursor, after, strict);
  };
  refresh(client, { predicate: (query) => older(query, true) });
  return client.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "success" && older(event.query, false)) {
      void client.invalidateQueries({ queryKey: event.query.queryKey, exact: true });
    }
  });
};

type EventOf = { readonly [E in Event as E["type"]]: E };

type Committed = Extract<Event, { readonly id: string }>;

const invalidating =
  (families: (event: Committed) => ReadonlyArray<QueryKey>) =>
  (client: QueryClient, event: Committed) =>
    invalidate(client, families(event));

const own = (id: string | null, key: (id: string) => QueryKey) => (id === null ? [] : [key(id)]);

const UNIT_SCOPE = "unit:";

const filesOf = (event: EventOf["operation.changed"]): ReadonlyArray<QueryKey> => {
  if (event.data.state === "running" || !event.scope.startsWith(UNIT_SCOPE)) return [];
  const unit = event.scope.slice(UNIT_SCOPE.length);
  return [keys.fileLists(unit), keys.fileContents(unit)];
};

const cachedUnitName = (client: QueryClient, unit: string): string | undefined => {
  const snapshot = client.getQueryData<Schemas["UnitSnapshot"]>(keys.unit(unit));
  if (snapshot !== undefined) return snapshot.unit.name;
  for (const [, list] of client.getQueriesData<Schemas["UnitList"]>({
    queryKey: roots.unitLists,
  })) {
    const found = list?.units.find((each) => each.id === unit);
    if (found !== undefined) return found.name;
  }
  return undefined;
};

/** Toasts async start failures only for the user who requested the start. */
export const startFailedNotice = (
  client: QueryClient,
  event: EventOf["unit.start.failed"],
): { readonly title: string; readonly detail: string } | undefined => {
  const me = client.getQueryData<Schemas["Me"] | null>(keys.me);
  if (me === undefined || me === null || event.data.actor !== `person:${me.person.id}`) {
    return undefined;
  }
  const name =
    (event.resourceId === null ? undefined : cachedUnitName(client, event.resourceId)) ??
    "the server";
  return { title: `Failed to start ${name}`, detail: event.data.reason };
};

const MAX_SEEN_FAILURES = 200;
const seenStartFailures = new Set<string>();

const rememberStartFailure = (id: string): boolean => {
  if (seenStartFailures.has(id)) return false;
  seenStartFailures.add(id);
  for (const oldest of seenStartFailures) {
    if (seenStartFailures.size <= MAX_SEEN_FAILURES) break;
    seenStartFailures.delete(oldest);
  }
  return true;
};

const startFailed = (client: QueryClient, event: EventOf["unit.start.failed"]) => {
  invalidate(client, [roots.units, roots.orgUsage, roots.history]);
  if (!rememberStartFailure(event.id)) return;
  const notice = startFailedNotice(client, event);
  if (notice !== undefined) toast("danger", notice.title, notice.detail);
};

const HANDLERS: {
  readonly [K in keyof EventOf]: (
    client: QueryClient,
    event: EventOf[K],
    build: BuildWatch,
  ) => void;
} = {
  "unit.state": invalidating((event) => [
    roots.units,
    roots.orgUsage,
    ...own(event.resourceId, keys.unitRuns),
  ]),
  "unit.start.failed": startFailed,
  "unit.metrics": (client, event) => pushSample(client, event.resourceId, event.data),
  // Server setup state derives from its setup operation, so refresh unit views too; a server's
  // files change once one of its operations (extract, compress, upload, delete) ends.
  "operation.changed": (client, event) =>
    invalidate(client, [
      roots.operations,
      roots.units,
      roots.orgUsage,
      ...own(event.resourceId, keys.operation),
      ...own(event.resourceId, keys.operationLog),
      ...filesOf(event),
    ]),
  "history.appended": invalidating((event) =>
    event.scope === "node" ? [roots.history, roots.people, roots.system] : [roots.history],
  ),
  "domain.changed": invalidating(() => [roots.domains, roots.units]),
  "backup.changed": invalidating(() => [roots.backups]),
  "alert.changed": invalidating(() => [roots.alerts]),
  "resource.changed": (client, event) => invalidate(client, RESOURCE_ROOTS[event.data.kind]),
  "resource.deleted": (client, event) => forget(client, event.resourceId),
  "capabilities.invalidated": rightsChanged,
  "rights.changed": rightsChanged,
  reset: (client, event, build) => {
    if (!build(event.data.buildId)) refetchAll(client);
  },
  "node.updating": () => announceUpdating(Date.now()),
};

export const applyEvent = <K extends keyof EventOf>(
  client: QueryClient,
  type: K,
  event: EventOf[K],
  build: BuildWatch = pageBuild,
) => HANDLERS[type](client, event, build);

const isEvent = (value: unknown): value is Event => Object.hasOwn(HANDLERS, typeOf(value) ?? "");

export type StreamState = "connecting" | "open" | "down";

/** Aggregated liveness of all required streams on the current page. */
export interface Liveness {
  /** `updating`: cut off after the node said it would stop for an update or restart. */
  readonly state: "live" | "connecting" | "reconnecting" | "updating" | "offline";
  readonly since: number | null;
}

/**
 * How long an announced update explains a cut: the updater's own budget. Past it, the node is
 * down, not updating.
 */
export const UPDATING_MS = 3 * 60_000;

/** While an update is announced, retry this often: the node is back within seconds of answering. */
const UPDATING_RETRY_MS = 1000;

const states = new Map<string, StreamState>();
const stateListeners = new Set<() => void>();
let online = true;
let liveness: Liveness = { state: "connecting", since: null };
/** When the node last announced it would stop to update, until the page is live again after. */
let updating: { readonly at: number; cut: boolean } | null = null;
let updatingTimer: ReturnType<typeof setTimeout> | undefined;

export const livenessOf = (
  all: ReadonlyArray<StreamState>,
  isOnline: boolean,
  last: Liveness,
  now: number,
  updatingAt: number | null = null,
): Liveness => {
  const open = all.length > 0 && all.every((each) => each === "open");
  if (isOnline && open) return { state: "live", since: null };
  const since = last.state === "live" ? now : last.since;
  if (!isOnline) return { state: "offline", since };
  if (updatingAt !== null && now - updatingAt < UPDATING_MS) return { state: "updating", since };
  return { state: all.includes("down") ? "reconnecting" : "connecting", since };
};

const publish = () => {
  const all = [...states.values()];
  const open = all.length > 0 && all.every((each) => each === "open");
  if (updating !== null && !open) updating.cut = true;
  // Live again after the cut: the update is over, whichever build answers.
  if (updating?.cut === true && open) {
    updating = null;
    clearTimeout(updatingTimer);
  }
  const next = livenessOf(all, online, liveness, Date.now(), updating?.at ?? null);
  if (next.state === liveness.state && next.since === liveness.since) return;
  liveness = next;
  for (const notify of stateListeners) notify();
};

/** The node said it is about to stop for an update or restart: a cut until it is back is expected. */
const announceUpdating = (at: number) => {
  updating = { at, cut: updating?.cut ?? false };
  clearTimeout(updatingTimer);
  updatingTimer = setTimeout(() => {
    updating = null;
    publish();
  }, UPDATING_MS);
  publish();
};

const setState = (scope: string, state: StreamState | null) => {
  if (state === null) states.delete(scope);
  else states.set(scope, state);
  publish();
};

const onOnline = () => {
  online = globalThis.navigator.onLine;
  publish();
};

const subscribeTo = (listeners: Set<() => void>) => (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const subscribeState = (listener: () => void) => {
  if (stateListeners.size === 0 && typeof globalThis.navigator !== "undefined") {
    online = globalThis.navigator.onLine;
    globalThis.addEventListener("online", onOnline);
    globalThis.addEventListener("offline", onOnline);
    publish();
  }
  stateListeners.add(listener);
  return () => {
    stateListeners.delete(listener);
    if (stateListeners.size > 0) return;
    globalThis.removeEventListener("online", onOnline);
    globalThis.removeEventListener("offline", onOnline);
  };
};

const subscribeLatest = subscribeTo(latestListeners);

export const useLiveness = () => useSyncExternalStore(subscribeState, () => liveness);

/** Registers a required stream as connecting or down before its snapshot cursor arrives so the liveness indicator stays accurate. */
export const useAwaitedStream = (scope: string, state: "connecting" | "down") => {
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- registers a stream the page needs before its read lets it open, so the indicator never counts only what happens to be open.
  useEffect(() => {
    setState(scope, state);
    return () => setState(scope, null);
  }, [scope, state]);
};

const subscribeUnits = (key: string) => (listener: () => void) => {
  if (key === "") return () => {};
  const ids = key.split("\0");
  for (const id of ids) {
    let set = unitListeners.get(id);
    if (set === undefined) {
      set = new Set();
      unitListeners.set(id, set);
    }
    set.add(listener);
  }
  return () => {
    for (const id of ids) {
      const set = unitListeners.get(id);
      if (set === undefined) continue;
      set.delete(listener);
      if (set.size === 0) unitListeners.delete(id);
    }
  };
};

export const useLatestSamples = () => useSyncExternalStore(subscribeLatest, () => latest);

/** The latest samples of each unit's current run, oldest first. */
export const useSampleHistory = (unit: string) =>
  useSyncExternalStore(subscribeUnits(unit), () => histories.get(unit) ?? NO_HISTORY);

/** Subscribes only to the named units and returns the shared histories map. */
export const useUnitsSampleHistories = (units: ReadonlyArray<string>) => {
  const key = units.join("\0");
  return useSyncExternalStore(subscribeUnits(key), () => histories);
};

export const getSampleHistories = () => histories;

const RETRY_MS = [1000, 2000, 5000, 10_000, 30_000];

const CLOSED = 2;

export interface StreamSource {
  readonly readyState: number;
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void;
  close(): void;
}

export interface StreamHost {
  readonly origin: string;
  readonly page: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  readonly open: (url: URL) => StreamSource;
  readonly now: () => number;
  readonly visible: () => boolean;
}

const browserHost = (): StreamHost => ({
  origin: globalThis.location.origin,
  page: globalThis,
  open: (url) => new EventSource(url, { withCredentials: true }),
  now: () => Date.now(),
  visible: () => document.visibilityState === "visible",
});

/** Polling interval to detect machine sleep (timers pause during sleep while wall-clock time advances). */
const TICK_MS = 15_000;

/** Gap threshold indicating sleep or tab suspension where the SSE connection may have died silently. */
const AWAY_MS = 60_000;

const isRestored = (event: globalThis.Event) => "persisted" in event && event.persisted === true;

/**
 * Opens scope's EventSource and returns its teardown. Closes immediately on pagehide to free one of
 * the browser's 6 HTTP/1.1 connections per origin, and reopens after bfcache restore, online,
 * visibility, or sleep wake.
 */
export const connect = (
  client: QueryClient,
  scope: string,
  after: string | undefined,
  host: StreamHost = browserHost(),
) => {
  let source: StreamSource | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let cursor = after;

  const onMessage = (message: MessageEvent<string>) => {
    if (message.lastEventId !== "") cursor = message.lastEventId;
    const parsed = parseJson(message.data);
    if (!isEvent(parsed)) return;
    if (parsed.type === "unit.metrics") enqueueSample(client, parsed.resourceId, parsed.data);
    else applyEvent(client, parsed.type, parsed);
  };

  let dropped = false;

  const open = () => {
    const url = new URL("/v1/events", host.origin);
    url.searchParams.set("scope", scope);
    if (cursor !== undefined) url.searchParams.set("after", cursor);
    const opened = host.open(url);
    source = opened;
    setState(scope, "connecting");
    opened.addEventListener("open", () => {
      attempt = 0;
      setState(scope, "open");
      if (dropped) {
        // The node drops the stream as a view runs out, so ask again whose eyes these are.
        refresh(client, { queryKey: keys.me });
        refetchFailed(client);
      }
      dropped = false;
    });
    for (const type of Object.keys(HANDLERS)) opened.addEventListener(type, onMessage);
    opened.addEventListener("error", () => {
      dropped = true;
      if (opened.readyState !== CLOSED) {
        setState(scope, "connecting");
        return;
      }
      // Server refused or closed the stream; recheck authentication in case the session expired.
      setState(scope, "down");
      refresh(client, { queryKey: keys.me });
      const wait =
        updating === null ? RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)] : UPDATING_RETRY_MS;
      timer = setTimeout(open, wait);
      attempt += 1;
    });
  };

  const close = () => {
    clearTimeout(timer);
    timer = undefined;
    source?.close();
    source = undefined;
    setState(scope, null);
  };

  const onPageShow = (event: globalThis.Event) => {
    if (isRestored(event) && source === undefined) {
      attempt = 0;
      open();
    }
  };

  const reopen = () => {
    if (source === undefined) return;
    clearTimeout(timer);
    source.close();
    attempt = 0;
    open();
  };

  let hiddenAt: number | null = null;
  const onVisibility = () => {
    if (!host.visible()) {
      hiddenAt = host.now();
      return;
    }
    if (hiddenAt !== null && host.now() - hiddenAt > AWAY_MS) reopen();
    hiddenAt = null;
  };

  let ticked = host.now();
  const watch = setInterval(() => {
    const now = host.now();
    if (now - ticked > TICK_MS + AWAY_MS) reopen();
    // Refetch transiently failed queries while the stream is open so the UI does not show errors under a Live badge.
    else if (states.get(scope) === "open") refetchFailed(client);
    ticked = now;
  }, TICK_MS);

  host.page.addEventListener("pagehide", close);
  host.page.addEventListener("pageshow", onPageShow);
  host.page.addEventListener("online", reopen);
  host.page.addEventListener("visibilitychange", onVisibility);
  const unfloor = after === undefined ? undefined : floor(client, after);
  open();
  return () => {
    unfloor?.();
    clearInterval(watch);
    host.page.removeEventListener("pagehide", close);
    host.page.removeEventListener("pageshow", onPageShow);
    host.page.removeEventListener("online", reopen);
    host.page.removeEventListener("visibilitychange", onVisibility);
    close();
  };
};

/** Keeps scope's EventSource open while mounted. Pass a stable after cursor and key the caller on scope to avoid reconnect loops. */
export const useEventStream = (scope: string, after: string | undefined) => {
  const client = useQueryClient();
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- keeps the scope's EventSource open while mounted and feeds its events into the query cache.
  useEffect(() => connect(client, scope, after), [client, scope, after]);
};
