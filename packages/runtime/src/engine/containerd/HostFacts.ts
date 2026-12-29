import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import { EngineError, failedAs } from "../EngineErrors.ts";
import { Version } from "./ContainerdMessages.ts";
import type { Connection } from "./Grpc.ts";

const OPERATION = "info";
const OLDEST_MAJOR = 2;

const read = (fs: FileSystem.FileSystem, path: string) =>
  Effect.mapError(fs.readFileString(path), failedAs(OPERATION));

export const bootId = (fs: FileSystem.FileSystem) =>
  Effect.map(read(fs, "/proc/sys/kernel/random/boot_id"), (text) => text.trim());

/** The host's own CPUs and memory: `/proc` shows them inside a container as well. */
export const capacity = Effect.fnUntraced(function* (fs: FileSystem.FileSystem) {
  const [stat, meminfo] = yield* Effect.all([read(fs, "/proc/stat"), read(fs, "/proc/meminfo")], {
    concurrency: 1,
  });
  const ncpu = stat.match(/^cpu\d+ /gmu)?.length ?? 1;
  const kib = /^MemTotal:\s+(\d+) kB$/mu.exec(meminfo)?.[1];
  if (kib !== undefined) return { ncpu, memTotalBytes: Number(kib) * 1024 };
  const detail = "/proc/meminfo is not readable.";
  return yield* EngineError.make({ operation: OPERATION, detail });
});

/** containerd's version. Fails when it is too old. */
export const version = Effect.fnUntraced(function* ({ call }: Pick<Connection, "call">) {
  const operation = "version";
  const { version: found } = yield* call(Version, {}, { operation });
  if (Number.parseInt(found.replace(/^v/u, ""), 10) >= OLDEST_MAJOR) return found;
  const detail = `containerd ${found} is too old. alloco needs ${OLDEST_MAJOR}.0 or newer.`;
  return yield* EngineError.make({ operation, detail });
});
