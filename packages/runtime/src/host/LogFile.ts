/**
 * Alloco's own log: `KEEP` files of `MAX_BYTES` in JSON lines. Writes are synchronous, so the last
 * lines before an exit are there. A write that fails never throws: the next one that works says how
 * many lines are lost. Readers skip a line that a full disk cut short.
 */
import * as NodeFS from "node:fs";

import { FileMode } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

export const DIRECTORY = "log";
export const FILE = "alloco.log";
const MAX_BYTES = 10 * 1024 * 1024;
const KEEP = 3;

export interface Options {
  readonly maxBytes?: number;
  readonly keep?: number;
  /** Stands in for the disk, for a test that fills it. */
  readonly append?: (fd: number, bytes: Uint8Array) => number;
}

const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

const rotated = (file: string, index: number) => (index === 0 ? file : `${file}.${index}`);

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const lostLine = (count: number, since: number, at: number) =>
  `{"message":"log.lines_lost","level":"WARN","timestamp":"${iso(at)}","annotations":{"count":${count},"since":"${iso(since)}"}}\n`;

export const writer = (dir: string, options: Options = {}) => {
  const { maxBytes = MAX_BYTES, keep = KEEP, append = NodeFS.writeSync } = options;
  const file = `${dir}/${FILE}`;
  let fd: number | undefined;
  let lost: { count: number; readonly since: number } | undefined;

  const open = () => {
    NodeFS.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIRECTORY });
    return (fd ??= NodeFS.openSync(file, "a", PRIVATE_FILE));
  };

  const close = () => {
    if (fd !== undefined) NodeFS.closeSync(fd);
    fd = undefined;
  };

  const rotate = () => {
    close();
    for (let index = keep - 1; index > 0; index--) {
      const from = rotated(file, index - 1);
      if (NodeFS.existsSync(from)) NodeFS.renameSync(from, rotated(file, index));
    }
  };

  return {
    /** Appends `line`. `at` (epoch ms) dates the notice of lines lost before it. */
    write: (line: string, at: number) => {
      try {
        const notice = lost === undefined ? "" : lostLine(lost.count, lost.since, at);
        const text = Buffer.from(`${notice}${line}\n`);
        const { size } = NodeFS.fstatSync(open());
        if (size > 0 && size + text.length > maxBytes) rotate();
        // The failed write may have left a part of its line.
        const bytes = lost === undefined ? text : Buffer.concat([Buffer.from("\n"), text]);
        for (let written = 0; written < bytes.length;) {
          written += append(open(), bytes.subarray(written));
        }
        lost = undefined;
      } catch {
        lost = { count: (lost?.count ?? 0) + 1, since: lost?.since ?? at };
        fd = undefined;
      }
    },
  };
};

export const parseLine = (line: string): Record<string, unknown> | undefined => {
  if (!line.startsWith("{")) return undefined;
  try {
    // oxlint-disable-next-line effecttsgo/global-json -- hot loop over up to ~140k log lines; Schema.fromJsonString stalls the event loop for seconds.
    const parsed: unknown = JSON.parse(line);
    return Predicate.isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

export const timeOf = (line: string): Option.Option<number> => {
  const timestamp = parseLine(line)?.["timestamp"];
  const millis = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  return Number.isNaN(millis) ? Option.none() : Option.some(millis);
};

/** The text of each file, the oldest first. */
export const readFiles = Effect.fn("LogFile.readFiles")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const names = Array.from({ length: KEEP }, (_, index) => rotated(`${dir}/${FILE}`, index));
  return yield* Effect.forEach(
    names.toReversed(),
    (name) =>
      fs.readFileString(name).pipe(
        Effect.catchIf(
          ({ reason }) => reason._tag === "NotFound",
          () => Effect.succeed(""),
        ),
      ),
    { concurrency: 1 },
  );
});

export const read = (dir: string) =>
  Effect.map(readFiles(dir), (texts) =>
    texts.flatMap((text) => text.split("\n")).filter((line) => Option.isSome(timeOf(line))),
  );
