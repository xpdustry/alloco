import * as NodeZlib from "node:zlib";

/**
 * Reads a unit's HTTP requests back from the gateway's access log, newest first: the live file
 * from its end, then the files Caddy rolled (gzipped by default), as long as Caddy keeps them.
 * Lines name their unit through `GatewayConfig.UNIT_FIELD`, so lines written before a unit was
 * tagged never show.
 */
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { SECRET_QUERY_PARAMS } from "#observability/Telemetry.ts";

import * as GatewayConfig from "./Config.ts";

export interface Request {
  /** When Caddy logged it, once answered: Unix milliseconds. */
  readonly at: number;
  readonly method: string;
  readonly host: string;
  /** Path and query, any credential in the query replaced by `REDACTED`. */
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

export class AccessLog extends Context.Service<AccessLog, Shape>()("alloco/gateway/AccessLog") {}

/** Most bytes one read scans before it hands back a cursor, however few requests it found. */
const SCAN_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;
/** Requests logged this close to a roll may land on either side of it. */
const ROLL_SLACK_MS = 1000;

/** Caddy's own list, on read too (for lines older than it), and a few more API keys go by. */
const SECRETS = Arr.dedupe([
  ...Arr.map(SECRET_QUERY_PARAMS, (name) => name.toLowerCase()),
  "access_token",
  "api_key",
  "apikey",
  "auth",
  "jwt",
  "key",
]);
const SECRET_VALUE = new RegExp(
  `([?&](?:${Arr.join(
    Arr.map(SECRETS, (name) => name.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")),
    "|",
  )})=)[^&#]*`,
  "giu",
);

const redacted = (uri: string) => uri.replaceAll(SECRET_VALUE, "$1REDACTED");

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

interface Cursor {
  readonly ts: number;
  /** Lines logged at exactly `ts` already passed, newest first. */
  readonly tie: number;
}

const CURSOR = /^(\d+(?:\.\d+)?)_(\d+)$/u;

const cursorOf = (text: string | undefined): Cursor | undefined => {
  const match = text === undefined ? null : CURSOR.exec(text);
  return match === null ? undefined : { ts: Number(match[1]), tie: Number(match[2]) };
};

const cursorText = (cursor: Cursor) => `${cursor.ts}_${cursor.tie}`;

const TS_KEY = '"ts":';

/** A line's `ts` in seconds without parsing the rest of it: Caddy writes it second. */
const tsOf = (line: string): number | undefined => {
  const start = line.indexOf(TS_KEY);
  if (start < 0) return undefined;
  const end = line.indexOf(",", start);
  const ts = Number(line.slice(start + TS_KEY.length, end < 0 ? undefined : end));
  return Number.isFinite(ts) ? ts : undefined;
};

/** What of a Caddy access log line a request is read from; the rest is ignored. */
const CaddyLine = Schema.Struct({
  ts: Schema.Finite,
  status: Schema.optional(Schema.Finite),
  duration: Schema.optional(Schema.Finite),
  size: Schema.optional(Schema.Finite),
  request: Schema.Struct({
    method: Schema.optional(Schema.String),
    host: Schema.optional(Schema.String),
    uri: Schema.optional(Schema.String),
    client_ip: Schema.optional(Schema.String),
    remote_ip: Schema.optional(Schema.String),
  }),
});
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(CaddyLine));

const requestOf = (line: string): Request | undefined =>
  Option.getOrUndefined(
    Option.map(decodeLine(line), ({ ts, status, duration, size, request }): Request => {
      const clientIp = request.client_ip ?? request.remote_ip ?? "";
      return {
        at: Math.round(ts * 1000),
        method: request.method ?? "",
        host: request.host ?? "",
        uri: redacted(request.uri ?? ""),
        status: status ?? 0,
        durationMs: Math.round((duration ?? 0) * 10_000) / 10,
        bytes: size ?? 0,
        clientIp: clientIp === "" ? null : clientIp,
      };
    }),
  );

const matches = (request: Request, query: Query) => {
  const { status, method, path } = query;
  if (status?.kind === "exact" && request.status !== status.status) return false;
  if (status?.kind === "class" && Math.floor(request.status / 100) !== status.hundreds) {
    return false;
  }
  if (method !== undefined && request.method.toUpperCase() !== method.toUpperCase()) return false;
  return path === undefined || request.uri.toLowerCase().includes(path.toLowerCase());
};

interface Source {
  readonly path: string;
  readonly gzip: boolean;
  /** No line in it was logged before this, give or take `ROLL_SLACK_MS`; `0` if unknown. */
  readonly from: number;
  /** Nor after this; `Infinity` for the live file. */
  readonly to: number;
}

/** Caddy's (lumberjack's) rolled name: `<stem>-2006-01-02T15-04-05.000<ext>`, in UTC. */
const rolledAt = (stem: string, ext: string, name: string): number | undefined => {
  if (!name.startsWith(`${stem}-`)) return undefined;
  const rest = name.slice(stem.length + 1);
  const stamp = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})\.(\d{3})(.*)$/u.exec(rest);
  if (stamp === null || (stamp[6] !== ext && stamp[6] !== `${ext}.gz`)) return undefined;
  const at = Date.parse(`${stamp[1]}T${stamp[2]}:${stamp[3]}:${stamp[4]}.${stamp[5]}Z`);
  return Number.isNaN(at) ? undefined : at;
};

const gunzip = (bytes: Uint8Array) =>
  Effect.callback<Uint8Array, Error>((resume) => {
    NodeZlib.gunzip(bytes, (error, result) =>
      resume(error === null ? Effect.succeed(result) : Effect.fail(error)),
    );
  });

const decoder = new TextDecoder();

export interface Options {
  readonly accessLog?: string | undefined;
  /** Bytes read at a time from the live file's end. */
  readonly chunkBytes?: number | undefined;
  readonly scanBytes?: number | undefined;
}

export const make = Effect.fn("AccessLog.make")(function* (options: Options = {}) {
  const fs = yield* FileSystem.FileSystem;
  const file = options.accessLog ?? GatewayConfig.ACCESS_LOG;
  const chunkBytes = options.chunkBytes ?? CHUNK_BYTES;
  const scanBytes = options.scanBytes ?? SCAN_BYTES;
  const slash = file.lastIndexOf("/");
  const dir = file.slice(0, slash);
  const base = file.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  const stem = dot < 0 ? base : base.slice(0, dot);
  const ext = dot < 0 ? "" : base.slice(dot);

  /** The live file, then the rolled ones newest first, each with the span its lines can hold. */
  const files = Effect.gen(function* () {
    const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
    const rolled = Arr.sort(
      Arr.filterMap(names, (name) => {
        const at = rolledAt(stem, ext, name);
        return at === undefined
          ? Result.failVoid
          : Result.succeed({ path: `${dir}/${name}`, gzip: name.endsWith(".gz"), at });
      }),
      Order.flip(Order.mapInput(Order.Number, (each: { readonly at: number }) => each.at)),
    );
    const live: Source = { path: file, gzip: false, from: rolled[0]?.at ?? 0, to: Infinity };
    return [
      live,
      ...Arr.map(rolled, (each, index): Source => ({
        path: each.path,
        gzip: each.gzip,
        from: rolled[index + 1]?.at ?? 0,
        to: each.at,
      })),
    ];
  });

  /** Hands `visit` the file's lines newest first, until it says stop; `true` if it did. */
  const backwards = (source: Source, visit: (line: string) => boolean): Effect.Effect<boolean> =>
    source.gzip
      ? fs.readFile(source.path).pipe(
          Effect.flatMap(gunzip),
          Effect.map((bytes) => {
            const lines = decoder.decode(bytes).split("\n");
            for (let index = lines.length - 1; index >= 0; index -= 1) {
              const line = lines[index] ?? "";
              if (line !== "" && !visit(line)) return true;
            }
            return false;
          }),
          Effect.orElseSucceed(() => false),
        )
      : Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* fs.open(source.path, { flag: "r" });
            let end = Number((yield* handle.stat).size);
            let carry = new Uint8Array(0);
            while (end > 0) {
              const start = Math.max(0, end - chunkBytes);
              const chunk = yield* handle.readAlloc(end - start, { position: BigInt(start) });
              const fresh = Option.getOrElse(chunk, () => new Uint8Array(0));
              const bytes = new Uint8Array(fresh.length + carry.length);
              bytes.set(fresh);
              bytes.set(carry, fresh.length);
              // What comes before the first newline may be cut: it waits for the chunk before.
              const first = start === 0 ? -1 : bytes.indexOf(0x0a);
              const cut = start > 0 && first < 0;
              carry = cut ? bytes : bytes.slice(0, Math.max(first, 0));
              const lines = cut ? [] : decoder.decode(bytes.slice(first + 1)).split("\n");
              for (let index = lines.length - 1; index >= 0; index -= 1) {
                const line = lines[index] ?? "";
                if (line !== "" && !visit(line)) return true;
              }
              end = start;
            }
            return false;
          }),
        ).pipe(Effect.orElseSucceed(() => false));

  const read: Shape["read"] = Effect.fn("AccessLog.read")(function* (unitId, query) {
    // Unit IDs hold no character JSON escapes.
    const tag = `"${GatewayConfig.UNIT_FIELD}":"${unitId}"`;
    const from = cursorOf(query.cursor);
    const requests: Array<Request> = [];
    // The line last looked at, whatever its unit: where a next page goes on from.
    let last: Cursor | undefined;
    let ended = false;
    // Spent only past the cursor: a page reading on from one always gets further.
    let budget = scanBytes;

    const visit = (line: string): boolean => {
      const ts = tsOf(line);
      if (ts === undefined) return true;
      last = { ts, tie: last?.ts === ts ? last.tie + 1 : 1 };
      if (from !== undefined && (ts > from.ts || (ts === from.ts && last.tie <= from.tie))) {
        return true;
      }
      if (query.since !== undefined && ts * 1000 < query.since) {
        ended = true;
        return false;
      }
      if (query.until !== undefined && ts * 1000 > query.until) return true;
      budget -= line.length + 1;
      if (line.includes(tag)) {
        const request = requestOf(line);
        if (request !== undefined && matches(request, query)) requests.push(request);
      }
      return requests.length < query.limit && budget > 0;
    };

    const newest = Math.min(
      from === undefined ? Infinity : from.ts * 1000,
      query.until ?? Infinity,
    );
    for (const source of yield* files) {
      if (source.from - ROLL_SLACK_MS > newest) continue;
      if (query.since !== undefined && source.to + ROLL_SLACK_MS < query.since) break;
      const stopped = yield* backwards(source, visit);
      if (ended) break;
      if (stopped) return { requests, next: last === undefined ? null : cursorText(last) };
    }
    return { requests, next: null };
  });

  return AccessLog.of({ read });
});

export const layer = (options: Options = {}) => Layer.effect(AccessLog, make(options));
