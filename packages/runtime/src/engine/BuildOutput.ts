/**
 * Files with the output of Git builds, for log shippers. A builder's own log can contain secrets,
 * so these only get lines whose secrets are masked.
 */
import { FileMode } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as JsonFile from "./containerd/JsonFile.ts";
import * as Logs from "./containerd/Logs.ts";
import * as LogTargets from "./containerd/LogTargets.ts";

const KEPT = Duration.days(1);
const SWEEP_EVERY = Duration.hours(1);
const MAX_BYTES = 30 * 1024 * 1024;
const BUILD_ID = /^bld_\w+$/u;
const PRIVATE_DIR = FileMode.dirOf({ owner: { r: true, w: true, x: true } });
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

export interface Options {
  readonly engineDir: string;
}

interface Build {
  readonly id: string;
  readonly organisation: string;
  readonly project: string;
  readonly firstLine: string;
}

/** A failure is logged and never reaches the build. */
interface Shape {
  /** Does nothing for a build that already has its files, such as one resumed after a restart. */
  readonly open: (build: Build) => Effect.Effect<void>;
  /** Does nothing for a build without files. */
  readonly append: (id: string, masked: ReadonlyArray<string>) => Effect.Effect<void>;
}

export class BuildOutput extends Context.Service<BuildOutput, Shape>()(
  "alloco/engine/BuildOutput",
) {}

const encoder = new TextEncoder();

const make = Effect.fn("BuildOutput.make")(function* ({ engineDir }: Options) {
  const fs = yield* FileSystem.FileSystem;
  const logsDir = `${engineDir}/logs`;
  const targets = LogTargets.make({ fs, engineDir });
  const fileOf = (id: string) => `${logsDir}/${id}/output.log`;

  const write = Effect.fnUntraced(function* (id: string, lines: ReadonlyArray<string>) {
    const now = yield* DateTime.now;
    const chunk = encoder.encode(`${Arr.join(lines, "\n")}\n`);
    yield* fs.writeFile(
      fileOf(id),
      Logs.recordsOf(DateTime.formatIso(now), { stream: "stdout", chunk }),
      { flag: "a", mode: PRIVATE_FILE },
    );
  });

  const removeIfOld = Effect.fnUntraced(function* (id: string) {
    const file = fileOf(id);
    const { mtime } = yield* fs.stat((yield* fs.exists(file)) ? file : `${logsDir}/${id}`);
    const oldest = (yield* Clock.currentTimeMillis) - Duration.toMillis(KEPT);
    if (Option.isSome(mtime) && mtime.value.getTime() > oldest) return;
    yield* targets.remove(id);
    yield* fs.remove(`${logsDir}/${id}`, { recursive: true, force: true });
  });

  const sweep = Effect.gen(function* () {
    const names = yield* JsonFile.names(fs, logsDir);
    yield* Effect.forEach(
      Arr.filter(names, (name) => BUILD_ID.test(name)),
      (id) =>
        Effect.catch(removeIfOld(id), (error) =>
          Effect.logWarning("a build's old output was not removed", { id, error }),
        ),
      { concurrency: 1, discard: true },
    );
  });
  const swept = Effect.catch(sweep, (error) =>
    Effect.logWarning("old build output was not removed", error),
  );
  yield* swept;
  yield* swept.pipe(Effect.delay(SWEEP_EVERY), Loops.forever, Background.forkScoped);

  return BuildOutput.of({
    open: Effect.fn("BuildOutput.open")(
      function* ({ id, organisation, project, firstLine }) {
        if (yield* fs.exists(fileOf(id))) return;
        yield* fs.makeDirectory(`${logsDir}/${id}`, { recursive: true, mode: PRIVATE_DIR });
        yield* write(id, [firstLine]);
        yield* targets.prepare;
        yield* targets.write({ id, kind: "build", organisation, project, server: "build" });
      },
      Effect.catch((error) => Effect.logWarning("log shippers may miss a build's output", error)),
    ),
    append: Effect.fnUntraced(
      function* (id, masked) {
        if (masked.length === 0 || !(yield* fs.exists(fileOf(id)))) return;
        const { size } = yield* fs.stat(fileOf(id));
        if (Number(size) < MAX_BYTES) yield* write(id, masked);
      },
      Effect.catch((error) => Effect.logWarning("a build's output is not being shipped", error)),
    ),
  });
});

export const layer = (options: Options) => Layer.effect(BuildOutput, make(options));

export const layerNone = Layer.succeed(
  BuildOutput,
  BuildOutput.of({ open: () => Effect.void, append: () => Effect.void }),
);
