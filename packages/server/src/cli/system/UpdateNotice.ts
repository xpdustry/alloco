/**
 * One line on stderr when a newer standalone CLI is out. It looks at most once a day, only after a
 * command someone ran in a terminal succeeded, never delays them by more than `PATIENCE`, and never
 * installs anything. `ALLOCO_NO_UPDATE_CHECK=1` turns it off.
 */
import * as NodeTty from "node:tty";

import { VERSION } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as Releases from "#system/Releases.ts";

import * as CliRelease from "./CliRelease.ts";

const EVERY = Duration.days(1);
const PATIENCE = Duration.millis(1500);

/** Commands a program drives, or that are about versions already. */
const QUIET_COMMANDS = new Set(["mcp", "self-update", "install", "update", "recover"]);
const QUIET_FLAGS = /^(?:--(?:json|help|version|completions|wizard)(?:=.*)?|-h|-v)$/u;

/** Whether a person reads this run: both outputs are terminals. */
export const Interactive = Context.Reference<boolean>(
  "alloco/cli/system/UpdateNotice/Interactive",
  { defaultValue: () => NodeTty.isatty(1) && NodeTty.isatty(2) },
);

const isSet = (name: string) =>
  Config.option(Config.NonEmptyString(name)).pipe(Config.map(Option.isSome));

const stampFile = Effect.gen(function* () {
  const path = yield* Path.Path;
  const cache = yield* Config.NonEmptyString("XDG_CACHE_HOME").pipe(
    Config.orElse(() =>
      Config.NonEmptyString("HOME").pipe(Config.map((home) => path.join(home, ".cache"))),
    ),
  );
  return path.join(cache, "alloco", "update-checked-at");
});

/** Claims today's look, before looking: offline or without a cache, the next command is not slowed. */
const claim = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* stampFile;
  const now = yield* Clock.currentTimeMillis;
  const last = yield* fs.readFileString(file).pipe(
    Effect.map(Number),
    Effect.orElseSucceed(() => 0),
  );
  // A stamp from the future, left by a clock set back, does not count.
  if (last <= now && now - last < Duration.toMillis(EVERY)) return false;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, String(now));
  return true;
});

const look = Effect.gen(function* () {
  const running = yield* CliRelease.Running;
  if (Option.isNone(running) || !(yield* Interactive)) return;
  if ((yield* isSet("ALLOCO_NO_UPDATE_CHECK")) || (yield* isSet("CI"))) return;
  if (!(yield* claim)) return;
  const latest = yield* CliRelease.latestVersion.pipe(Effect.timeout(PATIENCE));
  if ((Releases.compareVersions(latest, VERSION) ?? 0) <= 0) return;
  yield* Console.error(
    `\nalloco ${latest} is out (this is ${VERSION}). Update with: alloco self-update`,
  );
});

/** Run after a command succeeded; whatever goes wrong here is nobody's problem but its own. */
export const after = (argv: ReadonlyArray<string>) =>
  argv.length === 0 || argv.some((arg) => QUIET_COMMANDS.has(arg) || QUIET_FLAGS.test(arg))
    ? Effect.void
    : Effect.ignore(look);
