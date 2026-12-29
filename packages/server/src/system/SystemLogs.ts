/** Node › Logs: alloco's own log a page at a time, newest first, read from its rotated files. */
import { System } from "@alloco/contract";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import * as LogFile from "@alloco/runtime/host/LogFile.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";

export interface Query {
  readonly limit?: number | undefined;
  readonly levels?: ReadonlyArray<System.SystemLogLevel> | undefined;
  readonly search?: string | undefined;
  readonly before?: string | undefined;
}

/** A full 30 MiB log would otherwise stall every other request while it is read. */
const YIELD_EVERY = 2_000;

const LEVELS: ReadonlyMap<unknown, System.SystemLogLevel> = new Map([
  ["TRACE", "DEBUG"],
  ["DEBUG", "DEBUG"],
  ["WARN", "WARN"],
  ["ERROR", "ERROR"],
  ["FATAL", "ERROR"],
]);

const encodeJson = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown));
const textOf = (value: unknown): string => {
  if (Predicate.isString(value)) return value;
  if (Array.isArray(value)) return Arr.join(Arr.map(value, textOf), " ");
  return Option.getOrElse(encodeJson(value ?? ""), () => "");
};

const entryOf = (raw: string, parsed: Record<string, unknown>): System.SystemLogEntry => {
  const { timestamp, level, message, annotations, cause } = parsed;
  return {
    timestamp: textOf(timestamp),
    level: Predicate.isString(level) ? level : null,
    message: textOf(message),
    annotations:
      Predicate.isReadonlyObject(annotations) && Object.keys(annotations).length > 0
        ? { ...annotations }
        : null,
    cause: cause === undefined || cause === null ? null : textOf(cause),
    raw,
  };
};

const linesBackwards = function* (texts: ReadonlyArray<string>) {
  for (const text of texts.toReversed()) {
    for (let end = text.length; end > 0;) {
      const newline = text.lastIndexOf("\n", end - 1);
      yield text.slice(newline + 1, end);
      end = newline;
    }
  }
};

/**
 * The page `query` asks of `texts`, the files oldest first. A cursor is the page's last line by
 * its millisecond, and how many lines of that millisecond were read, whatever was searched for.
 */
export const page = Effect.fn("SystemLogs.page")(function* (
  texts: ReadonlyArray<string>,
  { limit = System.DEFAULT_SYSTEM_LOG_LIMIT, levels, search = "", before }: Query,
) {
  const [beforeMillis = Infinity, , beforeCount = 0] = before?.split("|").map(Number) ?? [];
  const needle = search.trim().toLowerCase();
  const counts = { DEBUG: 0, INFO: 0, WARN: 0, ERROR: 0 };
  const entries: Array<System.SystemLogEntry> = [];
  let nextCursor: string | null = null;
  let last = "";
  let [millis, count, scanned] = [Number.NaN, 0, 0];
  for (const raw of linesBackwards(texts)) {
    if (++scanned % YIELD_EVERY === 0) yield* Effect.yieldNow;
    const parsed = LogFile.parseLine(raw);
    const at = Date.parse(textOf(parsed?.["timestamp"]));
    if (parsed === undefined || Number.isNaN(at)) continue;
    count = at === millis ? count + 1 : 1;
    millis = at;
    if (!raw.toLowerCase().includes(needle)) continue;
    const level = LEVELS.get(parsed["level"]) ?? "INFO";
    counts[level] += 1;
    const isPast = at < beforeMillis || (at === beforeMillis && count > beforeCount);
    if (!isPast || levels?.includes(level) === false) continue;
    if (entries.length === limit) nextCursor ??= last;
    else entries.push(entryOf(raw, parsed));
    last = `${at}|00000000|${count}`;
  }
  const response: System.SystemLogsResponse = {
    entries,
    counts: { debug: counts.DEBUG, info: counts.INFO, warn: counts.WARN, error: counts.ERROR },
    nextCursor,
  };
  return response;
});

export interface Options {
  readonly dir?: string | undefined;
}

const make = Effect.fn("SystemLogs.make")(function* ({ dir }: Options) {
  const authorizer = yield* Authorizer;
  const platform = yield* Spans.services<FileSystem.FileSystem | Path.Path>();
  const read = Effect.fn("SystemLogs.read")(function* (principal: Principal, query: Query) {
    yield* authorizer.read(principal, (viewer) => viewer.require("system.read", {}));
    const texts =
      dir === undefined
        ? []
        : yield* LogFile.readFiles(dir).pipe(Effect.provideContext(platform), Effect.orDie);
    return yield* page(texts, query);
  });
  return { read };
});

export class SystemLogs extends Context.Service<SystemLogs>()("alloco/system/SystemLogs", {
  make,
}) {}

export const layer = (options: Options = {}) => Layer.effect(SystemLogs, make(options));
