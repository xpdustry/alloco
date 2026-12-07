/**
 * Append-only rotating JSON log files under the data directory (`KEEP` files of `MAX_BYTES`).
 * Docker's `json-file` and `local` drivers stop reading at the first torn record after ENOSPC
 * (as of Docker 29.7); these files are read line-by-line and skip torn lines. Writes are
 * synchronous so pre-exit logs reach disk, and write failures are counted and reported on
 * recovery rather than throwing.
 */
import * as NodeFS from "node:fs";

import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Str from "effect/String";

export const DIRECTORY = "log";
export const FILE = "alloco.log";
const MAX_BYTES = 10 * 1024 * 1024;
const KEEP = 3;

export interface Files {
  readonly mkdirSync: (path: string, mode: number) => void;
  readonly openSync: (path: string, mode: number) => number;
  readonly sizeOf: (fd: number) => number;
  readonly writeSync: (fd: number, bytes: Uint8Array, offset: number) => number;
  readonly closeSync: (fd: number) => void;
  readonly renameSync: (from: string, to: string) => void;
}

export const nodeFiles: Files = {
  mkdirSync: (path, mode) => {
    NodeFS.mkdirSync(path, { recursive: true, mode });
  },
  openSync: (path, mode) => NodeFS.openSync(path, "a", mode),
  sizeOf: (fd) => NodeFS.fstatSync(fd).size,
  writeSync: (fd, bytes, offset) => NodeFS.writeSync(fd, bytes, offset),
  closeSync: (fd) => NodeFS.closeSync(fd),
  renameSync: (from, to) => NodeFS.renameSync(from, to),
};

export interface Options {
  readonly maxBytes?: number;
  readonly keep?: number;
  readonly files?: Files;
}

export interface Writer {
  /** Appends `line` + `\n`; `at` (epoch ms) timestamps any preceding lost-lines notice. */
  readonly write: (line: string, at: number) => void;
}

const encoder = new TextEncoder();
const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

const rotated = (file: string, index: number) => (index === 0 ? file : `${file}.${index}`);

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const lostLine = (count: number, since: number, at: number) =>
  `{"message":"log.lines_lost","level":"WARN","timestamp":"${iso(at)}","annotations":{"count":${count},"since":"${iso(since)}"}}`;

export const writer = (dir: string, options: Options = {}): Writer => {
  const files = options.files ?? nodeFiles;
  const maxBytes = options.maxBytes ?? MAX_BYTES;
  const keep = options.keep ?? KEEP;
  const file = `${dir}/${FILE}`;
  let fd: number | undefined;
  let size = 0;
  // Tracks whether the last write failed mid-line so the next write starts on a fresh line.
  let torn = false;
  let lost = 0;
  let lostSince: number | undefined;

  const close = () => {
    if (fd === undefined) return;
    const open = fd;
    fd = undefined;
    try {
      files.closeSync(open);
    } catch {
      // Ignore close errors on an already-failed descriptor.
    }
  };

  const opened = () => {
    if (fd !== undefined) return fd;
    files.mkdirSync(dir, PRIVATE_DIRECTORY);
    const next = files.openSync(file, PRIVATE_FILE);
    fd = next;
    size = files.sizeOf(next);
    return next;
  };

  const rotate = () => {
    close();
    for (let index = keep - 1; index > 0; index--) {
      try {
        files.renameSync(rotated(file, index - 1), rotated(file, index));
      } catch {
        // Skip missing rotated files.
      }
    }
    torn = false;
  };

  const writeAll = (descriptor: number, bytes: Uint8Array) => {
    let offset = 0;
    while (offset < bytes.length) {
      const written = files.writeSync(descriptor, bytes, offset);
      offset += written;
      size += written;
    }
  };

  const write = (line: string, at: number) => {
    try {
      const body = `${lost > 0 && lostSince !== undefined ? `${lostLine(lost, lostSince, at)}\n` : ""}${line}\n`;
      let descriptor = opened();
      if (size > 0 && size + encoder.encode(body).length > maxBytes) {
        rotate();
        descriptor = opened();
      }
      writeAll(descriptor, encoder.encode(`${torn ? "\n" : ""}${body}`));
      torn = false;
      lost = 0;
      lostSince = undefined;
    } catch {
      torn = true;
      lost += 1;
      lostSince ??= at;
      close();
    }
  };

  return { write };
};

export const parseLine = (line: string): Record<string, unknown> | undefined => {
  if (line === "" || !line.startsWith("{")) return undefined;
  try {
    // oxlint-disable-next-line effecttsgo/global-json -- hot loop over up to ~140k log lines; Schema.fromJsonString stalls the event loop for seconds.
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? // oxlint-disable-next-line typescript/consistent-type-assertions -- runtime typeof + non-null + non-array guard above narrows to plain object record.
        (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

export const timeOf = (line: string): Option.Option<number> => {
  const parsed = parseLine(line);
  if (parsed === undefined || typeof parsed["timestamp"] !== "string") return Option.none();
  const millis = Date.parse(parsed["timestamp"]);
  return Number.isNaN(millis) ? Option.none() : Option.some(millis);
};

export const readFiles = Effect.fn("LogFile.readFiles")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(dir, FILE);
  return yield* Effect.forEach(
    Arr.reverse(Arr.makeBy(KEEP, (index) => rotated(file, index))),
    (name) =>
      fs.readFileString(name).pipe(
        Effect.catchIf(
          (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
          () => Effect.succeed(""),
        ),
      ),
    { concurrency: 1 },
  );
});

export const read = Effect.fn("LogFile.read")(function* (dir: string) {
  const texts = yield* readFiles(dir);
  return Arr.filter(
    Arr.flatMap(texts, (text) => Str.split(text, "\n")),
    (line) => Option.isSome(timeOf(line)),
  );
});
