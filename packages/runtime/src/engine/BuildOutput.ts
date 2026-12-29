/** Files with the output of Git builds, for log shippers: each build has several containers. */
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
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
import * as Masking from "./Masking.ts";

const KEPT = Duration.days(1);
const SWEEP_EVERY = Duration.hours(1);
const MAX_BYTES = 30 * 1024 * 1024;

interface Build {
  readonly id: string;
  readonly organisation: string;
  readonly project: string;
}

const make = Effect.fn("BuildOutput.make")(function* (engineDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const targets = LogTargets.make(fs, engineDir);
  const dirOf = (id: string) => `${engineDir}/logs/${id}`;
  const fileOf = (id: string) => Logs.outputOf(engineDir, id);

  /** What goes wrong here never reaches the build. */
  const orWarn = Effect.catch((error: { readonly message: string }) =>
    Effect.logWarning("log shippers may miss the output of a build", error),
  );

  const write = Effect.fnUntraced(function* (id: string, lines: ReadonlyArray<Masking.MaskedText>) {
    const at = yield* Effect.map(DateTime.now, DateTime.formatIso);
    const chunk = Masking.encode(Masking.joinLines(lines));
    yield* fs.writeFile(fileOf(id), Logs.recordsOf(at, { stream: "stdout", chunk }), {
      flag: "a",
      mode: JsonFile.PRIVATE_FILE,
    });
  });

  const removeIfOld = Effect.fnUntraced(function* (id: string) {
    const { mtime } = yield* Effect.catch(fs.stat(fileOf(id)), () => fs.stat(dirOf(id)));
    const oldest = (yield* Clock.currentTimeMillis) - Duration.toMillis(KEPT);
    if (Option.exists(mtime, (at) => at.getTime() > oldest)) return;
    yield* targets.remove(id);
    yield* fs.remove(dirOf(id), { recursive: true, force: true });
  });

  const sweep = JsonFile.names(fs, `${engineDir}/logs`).pipe(
    Effect.flatMap((names) =>
      Effect.forEach(names.filter(LogTargets.isBuild), (id) => orWarn(removeIfOld(id)), {
        concurrency: 1,
        discard: true,
      }),
    ),
    orWarn,
  );
  yield* sweep;
  yield* sweep.pipe(Effect.delay(SWEEP_EVERY), Loops.forever, Background.forkScoped);

  return {
    /** Keeps the files that a build has already, as one resumed after a restart does. */
    open: Effect.fn("BuildOutput.open")(function* (build: Build, firstLine: Masking.MaskedText) {
      const { id } = build;
      if (yield* fs.exists(fileOf(id))) return;
      yield* fs.makeDirectory(dirOf(id), { recursive: true, mode: JsonFile.PRIVATE_DIR });
      yield* write(id, [firstLine]);
      yield* targets.writeBuild(build);
    }, orWarn),
    /** Does nothing for a build without files. */
    append: Effect.fn("BuildOutput.append")(function* (
      id: string,
      lines: ReadonlyArray<Masking.MaskedText>,
    ) {
      if (lines.length === 0 || !(yield* fs.exists(fileOf(id)))) return;
      const { size } = yield* fs.stat(fileOf(id));
      if (Number(size) < MAX_BYTES) yield* write(id, lines);
    }, orWarn),
  };
});

export class BuildOutput extends Context.Service<
  BuildOutput,
  Effect.Success<ReturnType<typeof make>>
>()("alloco/engine/BuildOutput") {}

export const layer = (engineDir: string) => Layer.effect(BuildOutput, make(engineDir));

export const layerNone = Layer.succeed(BuildOutput, {
  open: () => Effect.void,
  append: () => Effect.void,
});
