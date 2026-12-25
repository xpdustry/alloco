import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Str from "effect/String";

import { EngineError } from "../EngineErrors.ts";

const numberAfter = (text: string, pattern: RegExp) => {
  const found = pattern.exec(text)?.[1];
  return found === undefined ? undefined : Number(found);
};

export const bootId = (fs: FileSystem.FileSystem) =>
  fs.readFileString("/proc/sys/kernel/random/boot_id").pipe(
    Effect.mapBoth({
      onSuccess: Str.trim,
      onFailure: (error) => EngineError.make({ operation: "info", detail: error.message }),
    }),
  );

/** The host's own CPUs, memory and boot time: `/proc` shows them inside a container as well. */
export const read = Effect.fn("HostFacts.read")(function* (fs: FileSystem.FileSystem) {
  const [stat, meminfo] = yield* Effect.all(
    [fs.readFileString("/proc/stat"), fs.readFileString("/proc/meminfo")],
    { concurrency: 1 },
  ).pipe(
    Effect.mapError((error) => EngineError.make({ operation: "info", detail: error.message })),
  );
  const bootedAt = numberAfter(stat, /^btime (\d+)$/mu);
  const memory = numberAfter(meminfo, /^MemTotal:\s+(\d+) kB$/mu);
  if (bootedAt === undefined || memory === undefined) {
    return yield* EngineError.make({
      operation: "info",
      detail: "/proc/stat or /proc/meminfo is not readable.",
    });
  }
  return {
    ncpu: stat.match(/^cpu\d+ /gmu)?.length ?? 1,
    memTotalBytes: memory * 1024,
    bootedAt: DateTime.formatIso(DateTime.makeUnsafe(bootedAt * 1000)),
  };
});
