/**
 * Reads a unit's HTTP requests back from the gateway's access log, newest first: the live file,
 * then the files Caddy rolled, as long as Caddy keeps them.
 */
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import * as Bounded from "@alloco/core/fibers/Bounded.ts";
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
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as CaddyConfig from "./CaddyConfig.ts";

export interface Request {
  /** When Caddy logged it, once answered: Unix milliseconds. */
  readonly at: number;
  readonly method: string;
  readonly host: string;
  /** Path and query, with credentials in the query and secrets of the server masked. */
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
  /** The domain asked for, ignoring case and any port; `*.example.com` takes every name under it. */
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

/** Files one read goes through before it hands back a cursor: Caddy rolls them at 25 MiB. */
const FILES = 3;
/** Most a rolled file may decompress to; one past it is skipped. */
const ROLLED_BYTES = 32 * 1024 * 1024;
/** Read at a time from the end of a file that is not compressed. */
const CHUNK_BYTES = 256 * 1024;
/** Reads at once, as each may hold a whole rolled file. */
const READS = 2;
/** Lines read before other work gets a turn. */
const LINES_PER_TURN = 500;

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

/**
 * Hides the value of each query or `;` parameter whose decoded name is a credential's, up to the
 * next `&`. Caddy's own filter misses an encoded name.
 */
export const redacted = (uri: string) => {
  const hash = uri.indexOf("#");
  const [path = "", ...parts] = (hash < 0 ? uri : uri.slice(0, hash)).split(/(?=[?&;])/u);
  let shown = path;
  let inQuery = false;
  let hiding = false;
  for (const part of parts) {
    const startsQuery: boolean = !inQuery && part.startsWith("?");
    if (hiding && !startsQuery && !part.startsWith("&")) continue;
    inQuery ||= startsQuery;
    const equals = part.indexOf("=");
    hiding = equals > 0 && SECRETS.has(decodedName(part.slice(1, equals)));
    shown += hiding ? `${part.slice(0, equals)}=REDACTED` : part;
  }
  return hash < 0 ? shown : `${shown}${uri.slice(hash)}`;
};

/** `404` or `4xx`; `undefined` for anything else. */
export const statusFilterOf = (text: string): StatusFilter | undefined => {
  if (/^[1-5]xx$/iu.test(text)) return { kind: "class", hundreds: Number(text[0]) };
  return /^[1-5]\d\d$/u.test(text) ? { kind: "exact", status: Number(text) } : undefined;
};

const Text = Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("")));
const Count = Schema.Finite.pipe(Schema.withDecodingDefault(Effect.succeed(0)));

const CaddyLine = Schema.Struct({
  ts: Schema.Finite,
  status: Count,
  duration: Count,
  size: Count,
  [CaddyConfig.UNIT_FIELD]: Schema.String,
  request: Schema.Struct({
    method: Text,
    host: Text,
    uri: Text,
    client_ip: Text,
    remote_ip: Text,
  }),
});
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(CaddyLine));

const requestOf = (line: typeof CaddyLine.Type, mask: Masking.Mask): Request => {
  const { method, host, uri, client_ip, remote_ip } = line.request;
  const clientIp = client_ip === "" ? remote_ip : client_ip;
  return {
    at: Math.round(line.ts * 1000),
    method,
    host,
    uri: mask.text(redacted(uri)),
    status: line.status,
    durationMs: Math.round(line.duration * 10_000) / 10,
    bytes: line.size,
    clientIp: clientIp === "" ? null : clientIp,
  };
};

const isHost = (asked: string, wanted: string) => {
  const hostname = asked.replace(/:\d+$/u, "").toLowerCase();
  const name = wanted.toLowerCase();
  return name.startsWith("*.") ? hostname.endsWith(name.slice(1)) : hostname === name;
};

const matches = (request: Request, { since, until, status, method, path, host }: Query) =>
  (since === undefined || request.at >= since) &&
  (until === undefined || request.at <= until) &&
  (status === undefined ||
    (status.kind === "exact"
      ? request.status === status.status
      : Math.floor(request.status / 100) === status.hundreds)) &&
  (method === undefined || request.method.toUpperCase() === method.toUpperCase()) &&
  (host === undefined || isHost(request.host, host)) &&
  (path === undefined || request.uri.toLowerCase().includes(path.toLowerCase()));

/** The request on a line, if it is the unit's and one the query asks for. */
const requestIn = (text: string, unitId: string, mask: Masking.Mask, query: Query) =>
  decodeLine(text).pipe(
    // The unit's tag may also be inside another field.
    Option.filter((line) => line[CaddyConfig.UNIT_FIELD] === unitId),
    Option.map((line) => requestOf(line, mask)),
    Option.filter((request) => matches(request, query)),
  );

interface Source {
  readonly name: string;
  /** When Caddy rolled it; the live file has yet to. */
  readonly rolled: number;
  /** When the file before it rolled, which finds the live file again once it rolled in turn. */
  readonly began: number;
}

/** Caddy's rolled name, in UTC: `<stem>-2006-01-02T15-04-05.000<ext>`, then `.gz` once compressed. */
const rolledAt = (rest: string) => {
  const stamp = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2}\.\d{3})$/u.exec(rest);
  return stamp === null ? NaN : Date.parse(`${stamp[1]}T${stamp[2]}:${stamp[3]}:${stamp[4]}Z`);
};

const cursorTo = ({ rolled, began }: Source, offset: number) =>
  rolled === Infinity ? `L${began}.${offset}` : `R${rolled}.${offset}`;

/** An offset past any file's end: the whole of it. */
const WHOLE = 999_999_999_999_999;

/** Which file a cursor reads on in, and before which byte; nothing once that file is gone. */
const resume = (sources: ReadonlyArray<Source>, cursor: string | undefined) => {
  if (cursor === undefined) return { index: 0, end: WHOLE };
  const [, kind, at, offset] = /^([LR])(\d{1,15})\.(\d{1,15})$/u.exec(cursor) ?? [];
  const index =
    kind === "L"
      ? sources.findLastIndex(({ rolled }) => rolled > Number(at))
      : sources.findIndex(({ rolled }) => rolled === Number(at));
  return index < 0 ? undefined : { index, end: Number(offset) };
};

/** Bytes of a file from `base`, where a line starts. */
interface Chunk {
  readonly base: number;
  readonly contents: Buffer;
}

/** The whole lines of a chunk with `tag` in them, newest first. */
const linesWith = function* (tag: string, { base, contents }: Chunk) {
  for (let start = contents.length; start > 0;) {
    const found = contents.lastIndexOf(tag, start - 1);
    if (found < 0) return;
    start = contents.lastIndexOf("\n", found) + 1;
    const stop = contents.indexOf("\n", found);
    // Caddy is still writing a line without a newline.
    if (stop >= 0) yield { start: base + start, text: contents.toString("utf8", start, stop) };
  }
};

/** Reads the lines of a plain file that end by `end`, as many as fit in a chunk. */
const chunkBefore = Effect.fnUntraced(function* (file: FileSystem.File, end: number) {
  for (let size = CHUNK_BYTES; ; size *= 2) {
    const start = Math.max(0, end - size);
    const read = yield* file.readAlloc(end - start, { position: BigInt(start) });
    const contents = Buffer.from(Option.getOrElse(read, () => new Uint8Array()));
    if (start === 0) return { base: 0, contents };
    // The line the chunk starts in is left to the next one, unless it is all there is.
    const first = contents.indexOf("\n") + 1;
    if (first > 0 && first < contents.length) {
      return { base: start + first, contents: contents.subarray(first) };
    }
  }
});

const gunzip = NodeUtil.promisify<NodeZlib.InputType, NodeZlib.ZlibOptions, Buffer>(
  NodeZlib.gunzip,
);

/** Caddy moved a file between its listing and its reading: the listing has to be read again. */
class Moved extends Schema.TaggedError<Moved>()("Moved", {}) {}

export interface Options {
  readonly accessLog?: string | undefined;
}

export const make = Effect.fn("AccessLog.make")(function* (options: Options = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const knownSecrets = yield* KnownSecrets;
  const reads = yield* Semaphore.make(READS);
  const { dir, base, name: stem, ext } = path.parse(options.accessLog ?? CaddyConfig.ACCESS_LOG);

  /** The live file, then the rolled ones newest first; one still compressing by its plain name. */
  const list = Effect.gen(function* () {
    const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
    const rolls = new Map<number, string>();
    for (const name of Arr.sort(names, Order.flip(Order.String))) {
      if (!name.startsWith(`${stem}-`)) continue;
      const plain = name.endsWith(".gz") ? name.slice(0, -3) : name;
      if (!plain.endsWith(ext)) continue;
      const at = rolledAt(plain.slice(stem.length + 1, plain.length - ext.length));
      if (!Number.isNaN(at)) rolls.set(at, name);
    }
    const files = [[Infinity, base] as const, ...rolls];
    return Arr.map(files, ([rolled, name], index): Source => {
      const began = files[index + 1]?.[0] ?? 0;
      return { name, rolled, began };
    });
  });

  /** What reads the file back: the lines before a byte of it, a chunk at a time. */
  const reader = Effect.fn("AccessLog.reader")(function* ({ name, rolled, began }: Source) {
    const file = path.join(dir, name);
    const live = rolled === Infinity;
    if (name.endsWith(".gz")) {
      const bytes = yield* Effect.mapError(fs.readFile(file), () => Moved.make({}));
      const contents = yield* Effect.tryPromise({
        try: () => gunzip(bytes, { maxOutputLength: ROLLED_BYTES }),
        catch: String,
      }).pipe(
        Effect.catch((cause) =>
          Effect.as(Effect.logWarning(`skipped the access log ${name}`, cause), Buffer.alloc(0)),
        ),
      );
      return {
        size: contents.length,
        before: (end: number) => Effect.succeed({ base: 0, contents: contents.subarray(0, end) }),
      };
    }
    const opened = yield* Effect.option(fs.open(file, { flag: "r" }));
    // Once open, it stays the same file when it rolls.
    if (live && (yield* list)[0]?.began !== began) return yield* Moved.make({});
    if (Option.isNone(opened)) {
      const none = {
        size: 0,
        before: () => Effect.succeed({ base: 0, contents: Buffer.alloc(0) }),
      };
      return live ? none : yield* Moved.make({});
    }
    const { size } = yield* opened.value.stat;
    return { size: Number(size), before: (end: number) => chunkBefore(opened.value, end) };
  });

  const readPage = Effect.fn("AccessLog.readPage")(function* (unitId: string, query: Query) {
    const sources = yield* list;
    const from = resume(sources, query.cursor);
    const requests: Array<Request> = [];
    if (from === undefined) return { requests, next: null };
    const secrets = yield* knownSecrets.of(unitId);
    const mask = Masking.make([], secrets);
    const tag = `"${CaddyConfig.UNIT_FIELD}":"${unitId}"`;
    let read = 0;
    for (const [index, source] of sources.slice(from.index, from.index + FILES).entries()) {
      const { size, before } = yield* reader(source);
      let end = Math.min(size, index === 0 ? from.end : WHOLE);
      while (end > 0) {
        const chunk = yield* before(end);
        end = chunk.base;
        for (const { start, text } of linesWith(tag, chunk)) {
          requests.push(...Option.toArray(requestIn(text, unitId, mask, query)));
          if (requests.length >= query.limit) return { requests, next: cursorTo(source, start) };
          read += 1;
          if (read % LINES_PER_TURN === 0) yield* Effect.yieldNow;
        }
      }
    }
    const older = sources[from.index + FILES];
    return { requests, next: older === undefined ? null : cursorTo(older, WHOLE) };
  }, Effect.scoped);

  const read = (unitId: string, query: Query): Effect.Effect<Page> =>
    readPage(unitId, query).pipe(Bounded.retry({ times: 5 }), Effect.orDie, reads.withPermits(1));

  return { read };
});

export class AccessLog extends Context.Service<AccessLog>()("alloco/domains/AccessLog", {
  make,
}) {}

export const layer = (options: Options = {}) => Layer.effect(AccessLog, make(options));
