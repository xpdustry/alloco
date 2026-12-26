/**
 * Reads a unit's HTTP requests back from the gateway's access log, newest first: the live file
 * from its end, then the files Caddy rolled (gzipped by default), as long as Caddy keeps them.
 * Lines name their unit through `GatewayConfig.UNIT_FIELD`, so lines written before a unit was
 * tagged never show.
 */
import * as NodeZlib from "node:zlib";

import { SECRET_QUERY_PARAMS } from "@alloco/core/observability/Telemetry.ts";
import { KnownSecrets } from "@alloco/runtime/engine/KnownSecrets.ts";
import * as Masking from "@alloco/runtime/engine/Masking.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as GatewayConfig from "./CaddyConfig.ts";

export interface Request {
  /** When Caddy logged it, once answered: Unix milliseconds. */
  readonly at: number;
  readonly method: string;
  readonly host: string;
  /**
   * Path and query, any credential in the query replaced by `REDACTED` and any secret of the
   * server masked. Caddy writes its log without alloco, so the file can still have those secrets.
   */
  readonly uri: string;
  /** `0` when the client left before an answer. */
  readonly status: number;
  readonly durationMs: number;
  /** Bytes of the response body. */
  readonly bytes: number;
  /** The client as Caddy resolved it, behind Cloudflare too; `null` if the line has none. */
  readonly clientIp: string | null;
}

export type StatusFilter =
  | { readonly kind: "exact"; readonly status: number }
  | { readonly kind: "class"; readonly hundreds: number };

export interface Query {
  readonly since?: number | undefined;
  readonly until?: number | undefined;
  readonly status?: StatusFilter | undefined;
  /** Matched anywhere in the path and query, ignoring case. */
  readonly path?: string | undefined;
  /** The domain asked for, ignoring case and any port. */
  readonly host?: string | undefined;
  readonly method?: string | undefined;
  readonly limit: number;
  /** Where the previous page stopped, from its `next`. */
  readonly cursor?: string | undefined;
}

export interface Page {
  readonly requests: ReadonlyArray<Request>;
  /** Pass back as `cursor` to read on, older; `null` once nothing older is kept. */
  readonly next: string | null;
}

interface Shape {
  readonly read: (unitId: string, query: Query) => Effect.Effect<Page>;
}

export class AccessLog extends Context.Service<AccessLog, Shape>()("alloco/domains/AccessLog") {}

/** Most bytes, decompressed, one read scans before it hands back a cursor. */
const SCAN_BYTES = 64 * 1024 * 1024;
/**
 * Most a rolled file may decompress to: Caddy rolls at 25 MiB. A file past it is skipped, and
 * one starts only with this much budget left, so a read reaching one always gets through it.
 */
const ROLLED_BYTES = 32 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;
/** Reads at once: each holds a chunk, or a rolled file's compressed bytes, at a time. */
const READS = 2;
/**
 * Caddy takes a line's time before it waits to write it: lines may be out of order by this
 * much, and land on either side of a roll.
 */
const SLACK_MS = 2000;

const SECRETS: ReadonlySet<string> = new Set(
  Arr.map(SECRET_QUERY_PARAMS, (name) => name.toLowerCase()),
);

const decodedName = (name: string) => {
  try {
    return decodeURIComponent(name).toLowerCase();
  } catch {
    return name.toLowerCase();
  }
};

/** `part` up to its first credential's value: Caddy's own filter also takes all up to the next `&`. */
const redactedPart = (part: string) => {
  for (const match of part.matchAll(/(?:^|[?;])([^=;?]*)=/gu)) {
    if (SECRETS.has(decodedName(match[1] ?? ""))) {
      return `${part.slice(0, match.index + match[0].length)}REDACTED`;
    }
  }
  return part;
};

const redactedParams = (text: string) => Arr.join(Arr.map(text.split("&"), redactedPart), "&");

/**
 * The value of each query (or `;` matrix) parameter whose name, decoded, is a credential's
 * becomes `REDACTED`: on read too, for lines older than Caddy's own filter.
 */
export const redacted = (uri: string) => {
  const hash = uri.indexOf("#");
  const whole = hash < 0 ? uri : uri.slice(0, hash);
  const query = whole.indexOf("?");
  const path = redactedParams(query < 0 ? whole : whole.slice(0, query));
  const params = query < 0 ? "" : `?${redactedParams(whole.slice(query + 1))}`;
  return `${path}${params}${hash < 0 ? "" : uri.slice(hash)}`;
};

const STATUS = /^([1-5])(?:xx|(\d\d))$/iu;

/** `404` or `4xx`; `undefined` for anything else. */
export const statusFilterOf = (text: string): StatusFilter | undefined => {
  const match = STATUS.exec(text);
  if (match === null) return undefined;
  const [, hundreds = "0", rest] = match;
  return rest === undefined
    ? { kind: "class", hundreds: Number(hundreds) }
    : { kind: "exact", status: Number(`${hundreds}${rest}`) };
};

/**
 * A file and how far into it a page read: bytes, decompressed. The live file is named by when
 * the file rolled before it was, so the same name finds it once it rolls in turn.
 */
interface Cursor {
  readonly file: "L" | "R";
  readonly at: number;
  readonly offset: number;
}

const CURSOR = /^([LR])(\d{1,15})\.(\d{1,15})$/u;
/** An offset past any file's end: the whole of it. */
const WHOLE = 999_999_999_999_999;

const cursorOf = (text: string | undefined): Cursor | undefined => {
  const match = text === undefined ? null : CURSOR.exec(text);
  return match === null
    ? undefined
    : { file: match[1] === "L" ? "L" : "R", at: Number(match[2]), offset: Number(match[3]) };
};

const cursorText = (cursor: Cursor) => `${cursor.file}${cursor.at}.${cursor.offset}`;

const TS_KEY = '"ts":';

/**
 * A line's time without parsing the rest of it (Caddy writes `ts` second), in the whole
 * milliseconds a request shows: a time copied from one finds it again.
 */
const msOf = (line: string): number | undefined => {
  const start = line.indexOf(TS_KEY);
  if (start < 0) return undefined;
  const end = line.indexOf(",", start);
  const ts = Number(line.slice(start + TS_KEY.length, end < 0 ? undefined : end));
  return Number.isFinite(ts) ? Math.round(ts * 1000) : undefined;
};

/** What of a Caddy access log line a request is read from; the rest is ignored. */
const CaddyLine = Schema.Struct({
  ts: Schema.Finite,
  status: Schema.optional(Schema.Finite),
  duration: Schema.optional(Schema.Finite),
  size: Schema.optional(Schema.Finite),
  [GatewayConfig.UNIT_FIELD]: Schema.optional(Schema.String),
  request: Schema.Struct({
    method: Schema.optional(Schema.String),
    host: Schema.optional(Schema.String),
    uri: Schema.optional(Schema.String),
    client_ip: Schema.optional(Schema.String),
    remote_ip: Schema.optional(Schema.String),
  }),
});
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(CaddyLine));

/** The request a line holds, if the unit it names, once parsed, is `unitId`. */
const requestOf = (
  line: string,
  unitId: string,
  maskText: Masking.Mask["text"],
): Request | undefined =>
  Option.getOrUndefined(
    Option.flatMap(decodeLine(line), (parsed) => {
      if (parsed[GatewayConfig.UNIT_FIELD] !== unitId) return Option.none();
      const { ts, status, duration, size, request } = parsed;
      const clientIp = request.client_ip ?? request.remote_ip ?? "";
      return Option.some({
        at: Math.round(ts * 1000),
        method: request.method ?? "",
        host: request.host ?? "",
        uri: maskText(redacted(request.uri ?? "")),
        status: status ?? 0,
        durationMs: Math.round((duration ?? 0) * 10_000) / 10,
        bytes: size ?? 0,
        clientIp: clientIp === "" ? null : clientIp,
      });
    }),
  );

/** `Example.com:8443` reads `example.com`; a bracketed IPv6 address keeps its brackets. */
const hostnameOf = (host: string) => host.replace(/:\d+$/u, "").toLowerCase();

/** `*.example.com` names every subdomain of it, as the gateway routes a wildcard domain. */
const isHost = (asked: string, wanted: string) => {
  const hostname = hostnameOf(asked);
  const name = wanted.toLowerCase();
  return name.startsWith("*.") ? hostname.endsWith(name.slice(1)) : hostname === name;
};

const matches = (request: Request, query: Query) => {
  const { status, method, path, host } = query;
  if (status?.kind === "exact" && request.status !== status.status) return false;
  if (status?.kind === "class" && Math.floor(request.status / 100) !== status.hundreds) {
    return false;
  }
  if (method !== undefined && request.method.toUpperCase() !== method.toUpperCase()) return false;
  if (host !== undefined && !isHost(request.host, host)) return false;
  return path === undefined || request.uri.toLowerCase().includes(path.toLowerCase());
};

interface Source {
  readonly path: string;
  readonly gzip: boolean;
  /** How a cursor names it: `L` and the roll before it, or `R` and its own roll. */
  readonly key: Pick<Cursor, "file" | "at">;
  /** No line in it was logged before this, give or take `SLACK_MS`; `0` if unknown. */
  readonly from: number;
  /** Nor after this; `Infinity` for the live file. */
  readonly to: number;
}

/** Caddy's (lumberjack's) rolled name: `<stem>-2006-01-02T15-04-05.000<ext>[.gz]`, in UTC. */
const rolledAt = (stem: string, ext: string, name: string): number | undefined => {
  if (!name.startsWith(`${stem}-`)) return undefined;
  const rest = name.slice(stem.length + 1);
  const stamp = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})\.(\d{3})(.*)$/u.exec(rest);
  if (stamp === null || (stamp[6] !== ext && stamp[6] !== `${ext}.gz`)) return undefined;
  const at = Date.parse(`${stamp[1]}T${stamp[2]}:${stamp[3]}:${stamp[4]}.${stamp[5]}Z`);
  return Number.isNaN(at) ? undefined : at;
};

/** One line as a scan meets it: its text, where it starts in its file, and its bytes there. */
interface Line {
  readonly text: string;
  readonly offset: number;
  readonly bytes: number;
}

const NEWLINE = 0x0a;
const decoder = new TextDecoder();

/** The whole lines of `bytes` (which starts at `base` in its file), oldest first. */
const linesIn = (bytes: Uint8Array, base: number): Array<Line> => {
  const lines: Array<Line> = [];
  let start = 0;
  for (let end = bytes.indexOf(NEWLINE); end >= 0; end = bytes.indexOf(NEWLINE, start)) {
    if (end > start) {
      const text = decoder.decode(bytes.subarray(start, end));
      lines.push({ text, offset: base + start, bytes: end + 1 - start });
    }
    start = end + 1;
  }
  return lines;
};

/** How far a rolled file decompressed, and whether all of it did: a broken or huge one did not. */
interface Decompressed {
  readonly read: number;
  readonly whole: boolean;
}

/** What a scan says of a line: go on, or stop with the page as it is. */
type Verdict = "go" | "stop";

/** How a plain file's scan ended: stopped by its visitor, read through, or not there to read. */
type Ending = "stopped" | "through" | "gone";

/** A page as it is read: what it holds, what it may still scan, and whether it is past `since`. */
interface Scan {
  readonly requests: Array<Request>;
  readonly limit: number;
  budget: number;
  ended: boolean;
  /** The request a line holds, if it is the unit's and passes the filters. */
  readonly take: (line: Line) => Request | undefined;
}

const scanOf = (
  unitId: string,
  query: Query,
  budget: number,
  maskText: Masking.Mask["text"],
): Scan => {
  // A pre-filter only: the parsed line must name the unit too.
  const tag = `"${GatewayConfig.UNIT_FIELD}":"${unitId}"`;
  const scan: Scan = {
    requests: [],
    limit: query.limit,
    // Spent on every line looked at, whatever becomes of it.
    budget,
    ended: false,
    take: (line) => {
      const ms = msOf(line.text);
      if (ms === undefined || (query.until !== undefined && ms > query.until)) return undefined;
      if (query.since !== undefined && ms < query.since) {
        scan.ended ||= ms < query.since - SLACK_MS;
        return undefined;
      }
      if (!line.text.includes(tag)) return undefined;
      const request = requestOf(line.text, unitId, maskText);
      return request !== undefined && matches(request, query) ? request : undefined;
    },
  };
  return scan;
};

/** Whether a whole file lies after `until` or before `since`, give or take the slack. */
const outside = (source: Source, query: Query): "newer" | "older" | undefined => {
  if (query.since !== undefined && source.to + SLACK_MS < query.since) return "older";
  return query.until !== undefined && source.from - SLACK_MS > query.until ? "newer" : undefined;
};

/** Where the next read starts: before `offset` in this file, or the whole of the one before. */
const nextOf = (sources: ReadonlyArray<Source>, index: number, offset: number) => {
  const source = sources[index];
  const older = sources[index + 1];
  if (offset > 0 && source !== undefined) return cursorText({ ...source.key, offset });
  return older === undefined ? null : cursorText({ ...older.key, offset: WHOLE });
};

export interface Options {
  readonly accessLog?: string | undefined;
  /** Bytes read at a time from a plain file's end. */
  readonly chunkBytes?: number | undefined;
  readonly scanBytes?: number | undefined;
  readonly rolledBytes?: number | undefined;
}

export const make = Effect.fn("AccessLog.make")(function* (options: Options = {}) {
  const fs = yield* FileSystem.FileSystem;
  const knownSecrets = yield* KnownSecrets;
  const file = options.accessLog ?? GatewayConfig.ACCESS_LOG;
  const chunkBytes = options.chunkBytes ?? CHUNK_BYTES;
  const scanBytes = options.scanBytes ?? SCAN_BYTES;
  const rolledBytes = options.rolledBytes ?? ROLLED_BYTES;
  const reads = yield* Semaphore.make(READS);
  const slash = file.lastIndexOf("/");
  const dir = file.slice(0, slash);
  const base = file.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  const stem = dot < 0 ? base : base.slice(0, dot);
  const ext = dot < 0 ? "" : base.slice(dot);

  /** The live file, then the rolled ones newest first; a roll still compressing, as its `.log`. */
  const files = Effect.gen(function* () {
    const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
    const byRoll = new Map<number, { readonly path: string; readonly gzip: boolean }>();
    for (const name of names) {
      const at = rolledAt(stem, ext, name);
      if (at === undefined) continue;
      const gzip = name.endsWith(".gz");
      if (!gzip || !byRoll.has(at)) byRoll.set(at, { path: `${dir}/${name}`, gzip });
    }
    const rolled = Arr.sort(
      Arr.map([...byRoll], ([at, each]) => ({ ...each, at })),
      Order.flip(Order.mapInput(Order.Number, (each: { readonly at: number }) => each.at)),
    );
    const newest = rolled[0]?.at ?? 0;
    const live: Source = {
      path: file,
      gzip: false,
      key: { file: "L", at: newest },
      from: newest,
      to: Infinity,
    };
    return [
      live,
      ...Arr.map(rolled, (each, index): Source => ({
        path: each.path,
        gzip: each.gzip,
        key: { file: "R", at: each.at },
        from: rolled[index + 1]?.at ?? 0,
        to: each.at,
      })),
    ];
  });

  /** Whether the live file rolled since `source` was listed: its path then names another file. */
  const rolledSince = (source: Source) =>
    source.key.file === "R"
      ? Effect.succeed(false)
      : Effect.map(files, ([live]) => live?.key.at !== source.key.at);

  /** Where a cursor resumes: which source, and the bytes of it still to read. */
  const resume = (sources: ReadonlyArray<Source>, cursor: Cursor | undefined) => {
    if (cursor === undefined) return { index: 0, end: Infinity };
    // The live file the cursor read has since rolled: it is the rolled file that began there.
    const index = sources.findIndex((source) =>
      cursor.file === "L"
        ? source.key.file === "L"
          ? source.key.at === cursor.at
          : source.from === cursor.at
        : source.key.file === "R" && source.key.at === cursor.at,
    );
    return index < 0 ? undefined : { index, end: cursor.offset };
  };

  /** Hands `visit` a plain file's lines before `end`, newest first, a chunk at a time. */
  const backwards = (source: Source, end: number, visit: (line: Line) => Verdict) =>
    Effect.scoped(
      Effect.gen(function* (): Effect.fn.Return<Ending, PlatformError.PlatformError, Scope.Scope> {
        const handle = yield* fs.open(source.path, { flag: "r" });
        // Open, it stays the same file through a roll; before that, it may be a newer one.
        if (yield* rolledSince(source)) return "gone";
        let until = Math.min(end, Number((yield* handle.stat).size));
        let carry = new Uint8Array(0);
        while (until > 0) {
          const start = Math.max(0, until - chunkBytes);
          const chunk = yield* handle.readAlloc(until - start, { position: BigInt(start) });
          const fresh = Option.getOrElse(chunk, () => new Uint8Array(0));
          const bytes = new Uint8Array(fresh.length + carry.length);
          bytes.set(fresh);
          bytes.set(carry, fresh.length);
          // What comes before the first newline may be cut: it waits for the chunk before.
          const first = start === 0 ? -1 : bytes.indexOf(NEWLINE);
          const cut = start > 0 && first < 0;
          carry = cut ? bytes : bytes.subarray(0, first + 1);
          // A line Caddy is still writing has no newline yet: `linesIn` leaves it out.
          const whole = cut ? [] : linesIn(bytes.subarray(first + 1), start + first + 1);
          for (let index = whole.length - 1; index >= 0; index -= 1) {
            const line = whole[index];
            if (line !== undefined && visit(line) === "stop") return "stopped";
          }
          until = start;
        }
        return "through";
      }),
    ).pipe(Effect.orElseSucceed((): Ending => "gone"));

  /**
   * Hands `visit` a rolled file's lines before `end`, oldest first, as it decompresses them a
   * chunk at a time; gives up on a file decompressing past `rolledBytes`.
   */
  const forwards = (source: Source, end: number, visit: (line: Line) => void) =>
    fs.readFile(source.path).pipe(
      Effect.flatMap((compressed) =>
        Effect.callback<Decompressed>((resume) => {
          const gunzip = NodeZlib.createGunzip({ chunkSize: chunkBytes });
          let carry = new Uint8Array(0);
          let at = 0;
          let settled = false;
          const settle = (whole: boolean) => {
            if (settled) return;
            settled = true;
            gunzip.destroy();
            resume(Effect.succeed({ read: at, whole }));
          };
          gunzip.on("data", (chunk: Uint8Array) => {
            if (settled) return;
            if (at + chunk.length > rolledBytes) return settle(false);
            const bytes = new Uint8Array(carry.length + chunk.length);
            bytes.set(carry);
            bytes.set(chunk, carry.length);
            const base = at - carry.length;
            at += chunk.length;
            const last = bytes.lastIndexOf(NEWLINE);
            for (const line of linesIn(bytes.subarray(0, last + 1), base)) {
              if (line.offset < end) visit(line);
            }
            carry = bytes.slice(last + 1);
            // Past where the page left off: the rest was read before.
            if (at >= end) settle(true);
          });
          gunzip.on("error", () => settle(false));
          gunzip.on("end", () => settle(true));
          gunzip.end(compressed);
          return Effect.sync(() => gunzip.destroy());
        }),
      ),
      Effect.orElseSucceed((): Decompressed => ({ read: 0, whole: false })),
    );

  /** Reads a plain file back from `end`: the offset of the line it stopped at, if it did, or `gone`. */
  const plain = Effect.fnUntraced(function* (scan: Scan, source: Source, end: number) {
    let oldest = 0;
    const ending = yield* backwards(source, end, (line) => {
      oldest = line.offset;
      scan.budget -= line.bytes;
      const request = scan.take(line);
      if (request !== undefined) scan.requests.push(request);
      return scan.ended || scan.requests.length >= scan.limit || scan.budget <= 0 ? "stop" : "go";
    });
    if (ending === "gone") return ending;
    return ending === "stopped" && !scan.ended ? oldest : undefined;
  });

  /**
   * Reads a rolled file whole, or not at all: the offset of the oldest request kept if more
   * were left for the next page, `0` if it filled the page, nothing if the page wants more.
   */
  const rolled = Effect.fnUntraced(function* (scan: Scan, source: Source, end: number) {
    // It waits for a read with room for it.
    if (scan.budget < rolledBytes) return Math.min(end, WHOLE);
    const need = scan.limit - scan.requests.length;
    const kept: Array<{ readonly request: Request; readonly offset: number }> = [];
    const decompressed = yield* forwards(source, end, (line) => {
      const request = scan.take(line);
      if (request === undefined) return;
      kept.push({ request, offset: line.offset });
      if (kept.length > need + 1) kept.shift();
    });
    scan.budget -= decompressed.read;
    // Half a file is no page: one that broke or grew past its bound is left out whole.
    if (!decompressed.whole) return undefined;
    const page = kept.slice(-need);
    for (let at = page.length - 1; at >= 0; at -= 1) {
      const each = page[at];
      if (each !== undefined) scan.requests.push(each.request);
    }
    if (kept.length > need) return page[0]?.offset ?? 0;
    return scan.requests.length >= scan.limit ? 0 : undefined;
  });

  /** Reads a source of either kind; `rolled` if the live file is no longer the one listed. */
  const readSource = Effect.fnUntraced(function* (scan: Scan, source: Source, end: number) {
    if (source.gzip) return yield* rolled(scan, source, end);
    const stop = yield* plain(scan, source, end);
    if (stop !== "gone") return stop;
    // Listed while Caddy compressed it, and done since: the same lines, at the same offsets.
    if (source.key.file === "R") {
      return yield* rolled(scan, { ...source, path: `${source.path}.gz`, gzip: true }, end);
    }
    return (yield* rolledSince(source)) ? "rolled" : undefined;
  });

  const masks = new WeakMap<() => unknown, Masking.Mask>();

  const readPage = Effect.fnUntraced(function* (unitId: string, query: Query) {
    const sources = yield* files;
    const from = resume(sources, cursorOf(query.cursor));
    // The file a cursor named is gone: so is everything older.
    if (from === undefined) return { requests: [], next: null };
    const secrets = yield* knownSecrets.of(unitId);
    const mask = masks.get(secrets) ?? Masking.make([], secrets);
    masks.set(secrets, mask);
    const scan = scanOf(unitId, query, scanBytes, mask.text);
    for (let index = from.index; index < sources.length; index += 1) {
      const source = sources[index];
      if (source === undefined || outside(source, query) === "older") break;
      if (outside(source, query) === "newer") continue;
      const stop = yield* readSource(scan, source, index === from.index ? from.end : Infinity);
      if (stop === "rolled") return stop;
      if (stop !== undefined) {
        return { requests: scan.requests, next: nextOf(sources, index, stop) };
      }
      if (scan.ended) break;
    }
    return { requests: scan.requests, next: null };
  });

  const read: Shape["read"] = (unitId, query) =>
    reads.withPermits(1)(
      Effect.gen(function* () {
        // The live file is read first, so nothing is lost by starting over; it rolls every 25 MiB.
        for (;;) {
          const page = yield* readPage(unitId, query);
          if (page !== "rolled") return page;
        }
      }),
    );

  return AccessLog.of({ read });
});

export const layer = (options: Options = {}) => Layer.effect(AccessLog, make(options));
