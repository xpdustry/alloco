/**
 * `alloco self-update`: replaces the standalone CLI binary it runs from, and nothing else. The node
 * updates its own containers with `alloco update run`, which this never touches.
 */
import { FileMode, VERSION } from "@alloco/contract";
import { Command, Flag } from "effect/cli";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as Releases from "#system/Releases.ts";

import * as CliRelease from "./CliRelease.ts";
import { OfflineFailed } from "./Failure.ts";
import { fields, type JsonSetting, print } from "./Output.ts";
import * as Progress from "./Progress.ts";

const DOWNLOAD_TIMEOUT = Duration.minutes(15);
const TRIAL_TIMEOUT = Duration.seconds(30);
const PRIVATE_EXECUTABLE = FileMode.of({ owner: { r: true, w: true, x: true } });

const failed = (detail: string) => OfflineFailed.make({ detail });

/** Runs the downloaded binary: one this machine cannot start must never replace one it can. */
const tryOut = Effect.fn("SelfUpdateCommand.tryOut")(function* (file: string, version: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const printed = yield* spawner.string(ChildProcess.make(file, ["--version"])).pipe(
    Effect.timeout(TRIAL_TIMEOUT),
    Effect.orElseSucceed(() => ""),
  );
  if (printed.trim() !== `alloco v${version}`) {
    return yield* failed(`the downloaded alloco ${version} does not run on this machine`);
  }
});

/**
 * Downloads `version` beside the running binary, checks it, then renames it into place: until that
 * last step the running binary is untouched, and at no point is it missing or half written.
 */
const replace = Effect.fn("SelfUpdateCommand.replace")(function* (
  running: CliRelease.StandaloneCli,
  version: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const progress = yield* Progress.make;
  const cannotReplace = () =>
    failed(`cannot replace ${running.path}: run this as a user who can write to its directory`);
  const current = yield* fs.stat(running.path).pipe(Effect.mapError(cannotReplace));
  // A directory beside the binary is on its filesystem, so the rename is atomic, and goes away
  // with whatever is left in it.
  const work = yield* fs
    .makeTempDirectoryScoped({ directory: path.dirname(running.path), prefix: ".alloco-" })
    .pipe(Effect.mapError(cannotReplace));
  const staged = path.join(work, "alloco");
  yield* Effect.gen(function* () {
    const file = yield* fs
      .open(staged, { flag: "wx", mode: PRIVATE_EXECUTABLE })
      .pipe(Effect.mapError(cannotReplace));
    yield* progress.step(`downloading alloco ${version}`);
    yield* CliRelease.download(version, running.asset, file, progress.bytes).pipe(
      Effect.timeoutOrElse({
        duration: DOWNLOAD_TIMEOUT,
        orElse: () =>
          Effect.fail(failed(`the download took over ${Duration.format(DOWNLOAD_TIMEOUT)}`)),
      }),
      Effect.ensuring(progress.done),
    );
    yield* file.sync;
  }).pipe(Effect.scoped);
  yield* progress.step(`checking alloco ${version} runs on this machine`);
  yield* tryOut(staged, version);
  // Root updating someone's own binary leaves it theirs.
  const [uid, gid] = [Option.getOrUndefined(current.uid), Option.getOrUndefined(current.gid)];
  if (process.getuid?.() === 0 && uid !== undefined && gid !== undefined) {
    yield* fs.chown(staged, uid, gid).pipe(Effect.mapError(cannotReplace));
  }
  yield* progress.step(`replacing ${running.path}`);
  yield* fs
    .chmod(staged, FileMode.fromStat(current.mode))
    .pipe(Effect.andThen(fs.rename(staged, running.path)), Effect.mapError(cannotReplace));
}, Effect.scoped);

const selfUpdate = Effect.fn("SelfUpdateCommand.selfUpdate")(function* (
  json: JsonSetting,
  check: boolean,
) {
  const running = yield* CliRelease.Running;
  if (Option.isNone(running)) {
    return yield* failed(
      "this alloco is not a standalone binary, so it cannot update itself. On a node it comes with the node's image (alloco update run); from Nix, upgrade the package (nix profile upgrade); from a checkout, pull and rebuild",
    );
  }
  const latest = yield* CliRelease.latestVersion;
  const order = Releases.compareVersions(latest, VERSION);
  if (order === undefined) {
    return yield* failed(`cannot tell whether ${latest} is newer than ${VERSION}`);
  }
  const available = order > 0;
  if (available && !check) yield* replace(running.value, latest);
  yield* print(
    json,
    { running: VERSION, latest, available, updated: available && !check },
    (result) =>
      result.updated
        ? [`updated ${running.value.path} from ${result.running} to ${result.latest}`]
        : fields([
            ["running", result.running],
            ["latest", result.latest],
            ["next", result.available ? "alloco self-update" : "nothing, this is up to date"],
          ]),
  );
});

export const selfUpdateCommand = (json: JsonSetting) =>
  Command.make(
    "self-update",
    {
      check: Flag.Boolean("check").pipe(
        Flag.withDescription("Only say whether a newer version is out; change nothing"),
        Flag.withDefault(false),
      ),
    },
    ({ check }) => selfUpdate(json, check),
  ).pipe(
    Command.withDescription(
      "Update this standalone CLI binary to the latest release (a node updates with alloco update)",
    ),
  );
