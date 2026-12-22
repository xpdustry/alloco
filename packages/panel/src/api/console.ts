/**
 * Server console client over WebSocket (/v1/units/{id}/console).
 * - Replays lines after the last seq, emits ready, then streams live lines.
 * - Gap frames backfill missing ranges from /console/output with backoff while holding the resume
 *   cursor before the first unfilled hole.
 * - Close code 1008 indicates lost access or an expired session; never reconnects.
 * - Pre-upgrade HTTP refusals surface as abnormal closes, so an unopened socket queries /v1/checks
 *   before reconnecting.
 * - Keeps recently unmounted sockets open for IDLE_GRACE_MS and caches lines in memory per session;
 *   cached lines stay hidden until the next socket proves access.
 * - Scrolling up loads older lines a page at a time (`?before=`), up to HISTORY_LINES; following the
 *   tail again trims back to MAX_LINES.
 */
import { useEffect, useState, useSyncExternalStore } from "react";

import { resetComposerStore } from "../console/composerState.ts";
import { api, read, readQuery, type Schemas } from "./client.ts";
import { ProblemError } from "./problem.ts";
import { isViewing, READ_ONLY } from "./viewing.ts";
import { parseJson, typeOf } from "./wire.ts";

type Line = Schemas["ConsoleLine"];
type ServerFrame = Schemas["ConsoleServerFrame"];
type ClientFrame = Schemas["ConsoleClientFrame"];
type FrameOf = { readonly [F in ServerFrame as F["type"]]: F };

export type ConsoleStatus =
  | { readonly kind: "connecting" }
  | { readonly kind: "live" }
  | { readonly kind: "retrying"; readonly attempt: number }
  | { readonly kind: "closed"; readonly reason: "forbidden" | "expired" };

export interface Hole {
  readonly from: number;
  readonly to: number;
  readonly state: "loading" | "retrying" | "pruned" | "skipped";
}

/**
 * Whether older lines can be loaded: `more` may hold some, `start` is the oldest the node keeps,
 * `capped` the most this browser holds.
 */
export type Older = "more" | "loading" | "failed" | "start" | "capped";

interface Snapshot {
  readonly lines: ReadonlyArray<Line>;
  readonly holes: ReadonlyArray<Hole>;
  readonly older: Older;
  /** Increments when the node restarts the console stream so React keys scoped by (stream, seq) do not collide. */
  readonly stream: number;
  readonly status: ConsoleStatus;
  readonly notice: string | null;
}

const EMPTY: Omit<Snapshot, "status" | "stream"> = {
  lines: [],
  holes: [],
  older: "more",
  notice: null,
};

type Closed = Extract<ConsoleStatus, { readonly kind: "closed" }>["reason"];
type Output = Schemas["ConsoleOutput"];

const MAX_LINES = 2000;
/** Maximum retained text in UTF-16 code units; caps 2,000 max-length (8 KiB) lines from using 32 MiB per console. */
const MAX_TEXT = 2 * 1024 * 1024;
/** How far back a reader may load while scrolled up, in lines and text. */
export const HISTORY_LINES = 20_000;
export const HISTORY_TEXT = 16 * 1024 * 1024;
/** Older lines one scroll-up loads. */
export const OLDER_PAGE = 1000;
const MAX_HOLES = 64;
const MAX_GAPS = 16;
const GAP_RETRY_MS = [1000, 2000, 5000, 10_000, 30_000];
const OUTPUT_LIMIT = 1000;
const RETRY_MS = [500, 1000, 2000, 5000, 10_000];
const REPLAY_FLUSH_MS = 250;
const CACHED_CONSOLES = 8;
const IDLE_GRACE_MS = 25_000;
const WARM_CONSOLES = 4;
const FRAME_TYPES: ReadonlySet<string> = new Set<ServerFrame["type"]>([
  "line",
  "gap",
  "ready",
  "sent",
  "error",
]);

const isFrame = (value: unknown): value is ServerFrame => FRAME_TYPES.has(typeOf(value) ?? "");

const appends = (lines: ReadonlyArray<Line>, incoming: ReadonlyArray<Line>) => {
  let last = lines.at(-1)?.seq ?? Number.NEGATIVE_INFINITY;
  for (const line of incoming) {
    if (line.seq <= last) return false;
    last = line.seq;
  }
  return true;
};

interface Keep {
  readonly lines: number;
  readonly text: number;
}

const TAIL: Keep = { lines: MAX_LINES, text: MAX_TEXT };
const HISTORY: Keep = { lines: HISTORY_LINES, text: HISTORY_TEXT };

/** The newest lines within `keep`, dropping the oldest first. */
const bounded = (lines: ReadonlyArray<Line>, keep: Keep = TAIL): ReadonlyArray<Line> => {
  let start = Math.max(0, lines.length - keep.lines);
  let text = 0;
  for (let index = lines.length - 1; index >= start; index -= 1) {
    text += lines[index]?.text.length ?? 0;
    if (text > keep.text) {
      start = index + 1;
      break;
    }
  }
  return start === 0 ? lines : lines.slice(start);
};

export const merge = (
  lines: ReadonlyArray<Line>,
  incoming: ReadonlyArray<Line>,
  keep: Keep = TAIL,
): ReadonlyArray<Line> =>
  bounded(
    appends(lines, incoming)
      ? [...lines, ...incoming]
      : [...new Map([...lines, ...incoming].map((line) => [line.seq, line])).values()].sort(
          (a, b) => a.seq - b.seq,
        ),
    keep,
  );

export type Row =
  | { readonly kind: "line"; readonly line: Line }
  | { readonly kind: "hole"; readonly hole: Hole };

export const rowsOf = (
  lines: ReadonlyArray<Line>,
  holes: ReadonlyArray<Hole>,
): ReadonlyArray<Row> => {
  const rows: Array<Row> = [];
  let next = 0;
  for (const line of lines) {
    for (; next < holes.length && (holes[next]?.from ?? 0) < line.seq; next += 1) {
      const hole = holes[next];
      if (hole !== undefined) rows.push({ kind: "hole", hole });
    }
    rows.push({ kind: "line", line });
  }
  for (const hole of holes.slice(next)) rows.push({ kind: "hole", hole });
  return rows;
};

interface Remembered {
  readonly lines: ReadonlyArray<Line>;
  readonly after: number | null;
}

const cache = new Map<string, Remembered>();
let epoch = 0;

const remember = (unit: string, remembered: Remembered) => {
  cache.delete(unit);
  if (remembered.lines.length === 0) return;
  cache.set(unit, remembered);
  for (const oldest of cache.keys()) {
    if (cache.size <= CACHED_CONSOLES) break;
    cache.delete(oldest);
  }
};

interface Warm {
  readonly connection: ConsoleConnection;
  readonly stop: () => void;
  readonly unwatch: () => void;
  holders: number;
  idle: ReturnType<typeof setTimeout> | undefined;
}

const warm = new Map<string, Warm>();

const cool = (entry: Warm) => {
  clearTimeout(entry.idle);
  entry.unwatch();
  if (warm.get(entry.connection.unit) === entry) warm.delete(entry.connection.unit);
  entry.stop();
};

const coolIdle = (keep: number) => {
  const idle = [...warm.values()].filter((entry) => entry.holders === 0);
  for (const entry of idle.slice(0, Math.max(0, idle.length - keep))) cool(entry);
};

/** Closes all open and warm console sockets and clears cached lines on session end. */
export const forgetConsoles = () => {
  epoch += 1;
  resetComposerStore();
  cache.clear();
  for (const entry of warm.values()) {
    cool(entry);
    entry.connection.end("expired");
  }
};

const nextFrame = (flush: () => void): (() => void) => {
  if (typeof globalThis.requestAnimationFrame === "function") {
    const frame = globalThis.requestAnimationFrame(flush);
    return () => globalThis.cancelAnimationFrame(frame);
  }
  const timer = setTimeout(flush, 0);
  return () => clearTimeout(timer);
};

export interface ConsoleSocket {
  readonly readyState: number;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  addEventListener(type: "close", listener: (event: CloseEvent) => void): void;
  send(data: string): void;
  close(code?: number): void;
}

export type OpenSocket = (unit: string, after: number | null) => ConsoleSocket;

const openSocket: OpenSocket = (unit, after) => {
  const url = new URL(`/v1/units/${encodeURIComponent(unit)}/console`, globalThis.location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (after !== null) url.searchParams.set("after", String(after));
  return new WebSocket(url);
};

export type ReadOutput = (
  unit: string,
  after: number,
  limit: number,
  signal: AbortSignal,
) => Promise<Output | undefined>;

export type ReadBefore = (
  unit: string,
  before: number,
  limit: number,
  signal: AbortSignal,
) => Promise<Output | undefined>;

const readBefore: ReadBefore = (unit, before, limit, signal) =>
  read(
    api.GET("/v1/units/{unitId}/console/output", {
      params: { path: { unitId: unit }, query: { before: String(before), limit: String(limit) } },
      signal,
    }),
  ).catch(() => undefined);

const readOutput: ReadOutput = (unit, after, limit, signal) =>
  read(
    api.GET("/v1/units/{unitId}/console/output", {
      params: { path: { unitId: unit }, query: { after: String(after), limit: String(limit) } },
      signal,
    }),
  ).catch(() => undefined);

/** WebSocket close code 1008 (policy violation): lost console.read access or expired session; do not reconnect. */
const CLOSED_BY_RIGHTS = 1008;

const closedBy = (event: CloseEvent): Closed =>
  event.reason === "expired" ? "expired" : "forbidden";

const retryDelay = (attempt: number) => RETRY_MS[Math.min(attempt - 1, RETRY_MS.length - 1)];

const gapRetryDelay = (failures: number) =>
  GAP_RETRY_MS[Math.min(failures - 1, GAP_RETRY_MS.length - 1)] ?? 30_000;

const prunedOf = (output: Output, after: number, to: number): Hole | null => {
  const end = Math.min(to, (output.oldestSeq ?? to + 1) - 1);
  return (output.truncated || output.oldestSeq === null || output.oldestSeq > after + 1) &&
    end > after
    ? { from: after + 1, to: end, state: "pruned" }
    : null;
};

interface Gap {
  from: number;
  readonly to: number;
  state: "loading" | "retrying";
  readonly stop: AbortController;
}

const REFUSALS = new Map<number, Closed>([
  [401, "expired"],
  [403, "forbidden"],
]);

const refusalOfError = (error: unknown): Closed | null =>
  error instanceof ProblemError ? (REFUSALS.get(error.status) ?? null) : null;

const refusalOfChecks = (result: Schemas["CheckResult"]): Closed | null =>
  result.decisions.some((decision) => decision.status === "deny") ? "forbidden" : null;

const refusalOf = (unit: string): Promise<Closed | null> =>
  read(
    api.POST("/v1/checks", {
      body: { checks: [{ action: "console.read", targets: { unit } }] },
    }),
  ).then(refusalOfChecks, refusalOfError);

export class ConsoleConnection {
  readonly unit: string;
  readonly #openSocket: OpenSocket;
  readonly #readOutput: ReadOutput;
  readonly #readBefore: ReadBefore;
  /** What the lines may grow to: the tail, or a history while someone reads back. */
  #keep: Keep = TAIL;
  #older: AbortController | undefined;
  readonly #listeners = new Set<() => void>();
  #epoch = epoch;
  #snapshot: Snapshot;
  #socket: ConsoleSocket | undefined;
  #after: number | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #attempt = 0;
  #running = false;
  #pending: Array<Line> = [];
  #cancelFlush: (() => void) | undefined;
  #replaying = true;
  #held: Remembered | undefined;
  readonly #gaps = new Set<Gap>();
  #lost: Array<Hole> = [];
  readonly #waits = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    unit: string,
    open: OpenSocket = openSocket,
    readAfter: ReadOutput = readOutput,
    readOlder: ReadBefore = readBefore,
  ) {
    this.unit = unit;
    this.#openSocket = open;
    this.#readOutput = readAfter;
    this.#readBefore = readOlder;
    this.#held = cache.get(unit);
    this.#snapshot = { ...EMPTY, stream: 0, status: { kind: "connecting" } };
  }

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getSnapshot = () => this.#snapshot;

  get stale() {
    return this.#epoch !== epoch || this.#snapshot.status.kind === "closed";
  }

  /** Opens the socket and returns a stop callback that closes it and caches shown lines. Cached lines stay hidden on restart until the new socket proves access. */
  readonly start = () => {
    if (this.#epoch !== epoch) this.#forget();
    this.#epoch = epoch;
    this.#running = true;
    this.#attempt = 0;
    this.#open();
    return () => {
      this.#running = false;
      clearTimeout(this.#timer);
      this.#socket?.close(1000);
      this.#socket = undefined;
      this.#flush();
      if (this.stale) {
        this.#forget();
        return;
      }
      const kept = this.#held ?? {
        lines: bounded(this.#snapshot.lines),
        after: this.#resumeAfter(),
      };
      remember(this.unit, kept);
      this.#discard();
      this.#held = kept;
      this.#snapshot = {
        ...this.#snapshot,
        lines: [],
        older: "more",
        status: { kind: "connecting" },
      };
    };
  };

  /** Loads the page of lines before the oldest shown, once at a time, keeping them while read. */
  readonly loadOlder = () => {
    const { lines, older } = this.#snapshot;
    const oldest = lines[0]?.seq;
    if (oldest === undefined || older === "loading" || older === "start" || older === "capped") {
      return;
    }
    if (oldest <= 1) {
      this.#update({ older: "start" });
      return;
    }
    if (lines.length >= HISTORY_LINES) {
      this.#update({ older: "capped" });
      return;
    }
    const stop = new AbortController();
    this.#older = stop;
    // Kept from now: live lines landing while this reads must not push out the line it reads
    // before, or the page would join the rest with a silent gap.
    const keep = this.#keep;
    this.#keep = HISTORY;
    this.#update({ older: "loading" });
    const limit = Math.min(OLDER_PAGE, HISTORY_LINES - lines.length);
    void this.#readBefore(this.unit, oldest, limit, stop.signal).then((output) => {
      if (this.#older !== stop) return;
      this.#older = undefined;
      if (output === undefined) {
        this.#keep = keep;
        this.#update({ older: "failed" });
        return;
      }
      const merged = merge(this.#snapshot.lines, output.lines, HISTORY);
      const first = output.lines[0]?.seq;
      // The page's own oldest went to make room (lines or text): this is all the tab holds.
      const cut = first !== undefined && merged[0]?.seq !== first;
      const reached = output.lines.length < limit || (first ?? 1) <= 1;
      this.#update({
        lines: merged,
        holes: this.#holes(merged),
        older:
          cut || (!reached && merged.length >= HISTORY_LINES)
            ? "capped"
            : reached
              ? "start"
              : "more",
      });
    });
  };

  /** Back on the tail: lets go of loaded history, down to what a followed console keeps. */
  readonly keepTail = () => {
    const loading = this.#older !== undefined;
    this.#older?.abort();
    this.#older = undefined;
    this.#keep = TAIL;
    const { lines, older } = this.#snapshot;
    const kept = bounded(lines);
    if (kept === lines && !loading) return;
    this.#update({
      lines: kept,
      holes: this.#holes(kept),
      older: kept === lines && older !== "loading" ? older : "more",
    });
  };

  readonly end = (reason: Closed) => {
    this.#running = false;
    clearTimeout(this.#timer);
    const socket = this.#socket;
    this.#socket = undefined;
    socket?.close(1000);
    this.#discard();
    this.#update({ ...EMPTY, status: { kind: "closed", reason } });
  };

  readonly send = (line: string): boolean => {
    if (isViewing()) {
      this.#update({ notice: READ_ONLY });
      return false;
    }
    if (this.#socket?.readyState !== WebSocket.OPEN || this.#snapshot.status.kind !== "live")
      return false;
    const frame: ClientFrame = { type: "command", line };
    this.#socket.send(JSON.stringify(frame));
    this.#update({ notice: null });
    return true;
  };

  #update(patch: Partial<Snapshot>) {
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const notify of this.#listeners) notify();
  }

  #resumeAfter(): number | null {
    if (this.#held !== undefined) return this.#held.after;
    let after = this.#snapshot.lines.at(-1)?.seq ?? null;
    for (const gap of this.#gaps) after = Math.min(after ?? gap.from - 1, gap.from - 1);
    return after;
  }

  #admit() {
    if (this.#held === undefined) return;
    this.#pending.unshift(...this.#held.lines);
    this.#held = undefined;
  }

  #forget() {
    this.#discard();
    this.#snapshot = { ...EMPTY, stream: this.#snapshot.stream, status: { kind: "connecting" } };
  }

  #discard() {
    this.#older?.abort();
    this.#older = undefined;
    this.#keep = TAIL;
    this.#cancelFlush?.();
    this.#cancelFlush = undefined;
    this.#pending = [];
    this.#held = undefined;
    this.#dropGaps();
    this.#lost = [];
  }

  #dropGaps() {
    for (const gap of this.#gaps) gap.stop.abort();
    this.#gaps.clear();
    for (const wait of this.#waits) clearTimeout(wait);
    this.#waits.clear();
  }

  #holes(lines: ReadonlyArray<Line>): ReadonlyArray<Hole> {
    const oldest = lines[0]?.seq;
    this.#lost = this.#lost
      .filter((hole) => oldest === undefined || hole.to >= oldest - 1)
      .slice(-MAX_HOLES);
    const reading = [...this.#gaps].map(({ from, to, state }): Hole => ({ from, to, state }));
    return [...this.#lost, ...reading].sort((a, b) => a.from - b.from).slice(-MAX_HOLES);
  }

  /** Buffers lines until ready, replay flush, or next animation frame. Bounds buffer size because hidden tabs do not paint frames. */
  #receive(line: Line) {
    this.#admit();
    this.#pending.push(line);
    if (this.#pending.length > MAX_LINES) {
      // Whoever reads back still has the lines before these: dropping one would hide a gap.
      if (this.#keep === HISTORY) return this.#flush();
      this.#pending.shift();
    }
    if (this.#cancelFlush !== undefined) return;
    if (this.#replaying) {
      const timer = setTimeout(() => this.#flush(), REPLAY_FLUSH_MS);
      this.#cancelFlush = () => clearTimeout(timer);
    } else {
      this.#cancelFlush = nextFrame(() => this.#flush());
    }
  }

  #flush(patch: Partial<Snapshot> = {}) {
    this.#cancelFlush?.();
    this.#cancelFlush = undefined;
    const held = this.#pending;
    this.#pending = [];
    if (held.length === 0 && Object.keys(patch).length === 0) return;
    const lines =
      held.length === 0 ? this.#snapshot.lines : merge(this.#snapshot.lines, held, this.#keep);
    // The oldest went to make room: what lies before it is no longer the start.
    const { older } = this.#snapshot;
    const dropped = older === "start" && (lines[0]?.seq ?? 0) > (this.#snapshot.lines[0]?.seq ?? 0);
    this.#update({
      ...patch,
      lines,
      holes: this.#holes(lines),
      ...(dropped ? { older: this.#keep === HISTORY ? "capped" : "more" } : {}),
    });
  }

  #open() {
    this.#flush();
    this.#replaying = true;
    this.#after = this.#resumeAfter();
    // New sockets replay everything after the cursor, including unfilled gaps.
    this.#dropGaps();
    const socket = this.#openSocket(this.unit, this.#after);
    this.#socket = socket;
    let opened = false;
    socket.addEventListener("open", () => {
      opened = true;
    });
    this.#update({
      status:
        this.#attempt === 0 ? { kind: "connecting" } : { kind: "retrying", attempt: this.#attempt },
      holes: this.#holes(this.#snapshot.lines),
    });
    socket.addEventListener("message", (message: MessageEvent<unknown>) => {
      if (typeof message.data !== "string" || socket !== this.#socket) return;
      const parsed = parseJson(message.data);
      if (isFrame(parsed)) this.#onFrame(parsed.type, parsed);
    });
    socket.addEventListener("close", (event) => this.#onClose(socket, event, opened));
  }

  readonly #frames: { readonly [K in keyof FrameOf]: (frame: FrameOf[K]) => void } = {
    line: (frame) => this.#receive(frame),
    gap: (frame) => {
      this.#admit();
      void this.#fill(frame.from, frame.to);
    },
    ready: (frame) => {
      if (this.#after !== null && frame.latestSeq < this.#after) {
        this.#restart();
        return;
      }
      this.#attempt = 0;
      this.#replaying = false;
      this.#admit();
      this.#flush({ status: { kind: "live" } });
    },
    sent: () => undefined,
    error: (frame) => this.#update({ notice: frame.message }),
  };

  #onFrame<K extends keyof FrameOf>(type: K, frame: FrameOf[K]) {
    this.#frames[type](frame);
  }

  /** Resets the stream when the node's console restarts before our cursor so old seq keys do not hide new lines. */
  #restart() {
    const socket = this.#socket;
    this.#socket = undefined;
    socket?.close(1000);
    this.#discard();
    this.#snapshot = {
      ...this.#snapshot,
      lines: [],
      holes: [],
      older: "more",
      stream: this.#snapshot.stream + 1,
    };
    this.#open();
  }

  #wait(ms: number) {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.#waits.delete(timer);
        resolve();
      }, ms);
      this.#waits.add(timer);
    });
  }

  /** Backfills gap lines from /console/output with backoff while holding the resume cursor before the gap. */
  async #fill(from: number, to: number) {
    const gap: Gap = {
      from: Math.max(from, to - MAX_LINES + 1),
      to,
      state: "loading",
      stop: new AbortController(),
    };
    const oldest = this.#gaps.size < MAX_GAPS ? undefined : this.#gaps.values().next().value;
    if (oldest !== undefined) {
      // Cancel the oldest gap read so at most MAX_GAPS remain in flight and the cursor can advance.
      oldest.stop.abort();
      this.#gaps.delete(oldest);
      this.#lost.push({ from: oldest.from, to: oldest.to, state: "skipped" });
    }
    // Followed, the lines before the gap go as it fills; read back, they stay above what it skips.
    if (this.#keep === HISTORY && gap.from > from) {
      this.#lost.push({ from, to: gap.from - 1, state: "skipped" });
    }
    this.#gaps.add(gap);
    this.#showHoles();
    let failures = 0;
    while (gap.from <= to && this.#snapshot.status.kind !== "closed") {
      const after = gap.from - 1;
      const output = await this.#readOutput(
        this.unit,
        after,
        Math.min(to - after, OUTPUT_LIMIT),
        gap.stop.signal,
      );
      // Discard responses for gaps dropped by a reconnect or stop.
      if (!this.#gaps.has(gap)) return;
      if (output === undefined) {
        failures += 1;
        gap.state = "retrying";
        this.#showHoles();
        await this.#wait(gapRetryDelay(failures));
        if (!this.#gaps.has(gap)) return;
        continue;
      }
      failures = 0;
      gap.state = "loading";
      const pruned = prunedOf(output, after, to);
      if (pruned !== null) this.#lost.push(pruned);
      const last = output.lines.at(-1);
      if (last === undefined) break;
      gap.from = last.seq + 1;
      this.#pending.push(...output.lines);
      this.#flush();
    }
    this.#gaps.delete(gap);
    this.#showHoles();
  }

  #showHoles() {
    this.#update({ holes: this.#holes(this.#snapshot.lines) });
  }

  #current(socket: ConsoleSocket) {
    return socket === this.#socket && this.#running;
  }

  #onClose(socket: ConsoleSocket, event: CloseEvent, opened: boolean) {
    if (!this.#current(socket)) return;
    if (event.code === CLOSED_BY_RIGHTS) {
      this.#close(closedBy(event));
      return;
    }
    if (opened) this.#retry();
    else void this.#probe();
  }

  async #probe() {
    const refusal = await refusalOf(this.unit);
    if (!this.#running) return;
    if (refusal === null) this.#retry();
    else this.#close(refusal);
  }

  #close(reason: Closed) {
    if (reason === "expired") forgetConsoles();
    else cache.delete(this.unit);
    this.end(reason);
  }

  #retry() {
    this.#attempt += 1;
    this.#update({ status: { kind: "retrying", attempt: this.#attempt } });
    this.#timer = setTimeout(() => this.#open(), retryDelay(this.#attempt));
  }
}

const release = (entry: Warm) => {
  entry.holders -= 1;
  if (entry.holders > 0) return;
  // Shown again it follows the newest line: the history read back is not kept for it.
  entry.connection.keepTail();
  if (entry.connection.stale) {
    cool(entry);
    return;
  }
  entry.idle = setTimeout(() => cool(entry), IDLE_GRACE_MS);
  coolIdle(WARM_CONSOLES);
};

const keep = (connection: ConsoleConnection): Warm => {
  const entry: Warm = {
    connection,
    stop: connection.start(),
    unwatch: connection.subscribe(() => {
      if (entry.holders === 0 && connection.stale) cool(entry);
    }),
    holders: 0,
    idle: undefined,
  };
  return entry;
};

/** Returns a warm console for unit or creates a new one. Sockets open only via holdConsole. */
export const leaseConsole = (
  unit: string,
  create: (unit: string) => ConsoleConnection = (each) => new ConsoleConnection(each),
): ConsoleConnection => {
  const entry = warm.get(unit);
  return entry === undefined || entry.connection.stale ? create(unit) : entry.connection;
};

/** Holds a leased console open while mounted; releasing starts the IDLE_GRACE_MS close timer. */
export const holdConsole = (connection: ConsoleConnection): (() => void) => {
  const known = warm.get(connection.unit);
  if (known !== undefined && known.connection !== connection) cool(known);
  const held = known?.connection === connection ? known : keep(connection);
  clearTimeout(held.idle);
  held.idle = undefined;
  held.holders += 1;
  warm.delete(connection.unit);
  warm.set(connection.unit, held);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release(held);
  };
};

/** Subscribes to unit's console while mounted. Key the calling component on unit. */
export const useConsole = (unit: string) => {
  const connection: ConsoleConnection = useState(() => leaseConsole(unit))[0];
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- holds the console WebSocket open while the tab is mounted, and warm for a moment after.
  useEffect(() => holdConsole(connection), [connection]);
  const snapshot = useSyncExternalStore(connection.subscribe, connection.getSnapshot);
  return {
    ...snapshot,
    send: connection.send,
    loadOlder: connection.loadOlder,
    keepTail: connection.keepTail,
  };
};

export const runLogsQuery = (unit: string, run: string) =>
  readQuery(["runLogs", unit, run] as const, (signal) =>
    api.GET("/v1/units/{unitId}/runs/{runId}/logs", {
      params: { path: { unitId: unit, runId: run } },
      signal,
    }),
  );
