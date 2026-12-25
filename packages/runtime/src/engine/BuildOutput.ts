/**
 * Files with the output of Git builds, for log shippers. A builder's own log can contain secrets,
 * so these only get lines whose secrets are masked.
 */
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as JsonFile from "./containerd/JsonFile.ts";
import * as Logs from "./containerd/Logs.ts";
import * as LogTargets from "./containerd/LogTargets.ts";

const KEPT = Duration.days(1);
const TARGET = /^(?<id>bld_\w+)\.json$/u;

export interface Options {
  readonly engineDir: string;
}

interface Build {
  readonly id: string;
  readonly organisation: string;
  readonly project: string;
}

interface Shape {
  readonly open: (build: Build) => Effect.Effect<void>;
  /** Does nothing for a build that is not open. */
  readonly append: (id: string, masked: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly close: (id: string) => Effect.Effect<void>;
}

export class BuildOutput extends Context.Service<BuildOutput, Shape>()(
  "alloco/engine/BuildOutput",
) {}

const encoder = new TextEncoder();

const make = Effect.fn("BuildOutput.make")(function* ({ engineDir }: Options) {
  const fs = yield* FileSystem.FileSystem;
  const logs = Logs.make({ fs, dir: `${engineDir}/logs` });
  const targets = LogTargets.make({ fs, engineDir });
  const live = new Set<string>();

  const removeOld = Effect.gen(function* () {
    const oldest = (yield* Clock.currentTimeMillis) - Duration.toMillis(KEPT);
    const files = yield* JsonFile.names(fs, targets.dir);
    const ids = Arr.flatMap(files, (name) => {
      const id = TARGET.exec(name)?.groups?.["id"];
      return id === undefined || live.has(id) ? [] : [id];
    });
    yield* Effect.forEach(
      ids,
      Effect.fnUntraced(function* (id) {
        const { mtime } = yield* fs.stat(`${targets.dir}/${id}.json`);
        if (Option.isSome(mtime) && mtime.value.getTime() > oldest) return;
        yield* targets.remove(id);
        yield* logs.remove(id);
      }),
      { concurrency: 1, discard: true },
    );
  });

  return BuildOutput.of({
    open: Effect.fn("BuildOutput.open")(
      function* ({ id, organisation, project }) {
        if (live.has(id)) return;
        live.add(id);
        yield* removeOld;
        yield* logs.begin(id);
        yield* targets.prepare;
        yield* targets.write({ id, kind: "build", organisation, project, server: "build" });
      },
      Effect.catch((error) => Effect.logWarning("log shippers may miss a build's output", error)),
    ),
    append: (id, masked) =>
      masked.length === 0
        ? Effect.void
        : logs.append(id, {
            stream: "stdout",
            chunk: encoder.encode(`${Arr.join(masked, "\n")}\n`),
          }),
    close: (id) =>
      Effect.suspend(() => {
        live.delete(id);
        return logs.finish(id);
      }),
  });
});

export const layer = (options: Options) => Layer.effect(BuildOutput, make(options));

export const layerNone = Layer.succeed(
  BuildOutput,
  BuildOutput.of({
    open: () => Effect.void,
    append: () => Effect.void,
    close: () => Effect.void,
  }),
);
