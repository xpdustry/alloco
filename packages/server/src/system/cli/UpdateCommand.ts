import { updateNode } from "@alloco/cli/SystemCommands.ts";
import { VERSION } from "@alloco/contract";
import * as Logger from "@alloco/core/observability/Logger.ts";
import * as SelfContainers from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import * as Host from "@alloco/runtime/host/Host.ts";
import { Command, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as Releases from "../Releases.ts";
import { OfflineFailed } from "../SystemErrors.ts";
import * as Updater from "../Updater.ts";
import * as UpdateRecord from "../UpdateRecord.ts";
import { usage } from "./Failure.ts";
import { container, dataDir, node, socket, valued } from "./Flags.ts";
import { refuseInsideNode } from "./HostGuard.ts";
import { fields, type JsonSetting, orDash, print, when } from "./Output.ts";

const RESUME = "alloco update resume";

const NEXT: Record<UpdateRecord.Next, string> = {
  none: "nothing",
  on: `the new version was accepted, so finish with it: \`${RESUME}\``,
  back: `go back to the previous version: \`${RESUME}\``,
};

const describe = (record: UpdateRecord.UpdateRecord | null): ReadonlyArray<string> =>
  record === null
    ? ["no update recorded"]
    : fields([
        [record.kind, record.updateId],
        ["to", record.to.version],
        ["stage", record.stage],
        ...(record.next === "none"
          ? []
          : [["note", "unless an updater still runs, this update broke off"] as const]),
        ["next", NEXT[record.next]],
        ["failure", orDash(record.failure)],
        ["updated", when(record.updatedAt)],
      ]);

const engineFlags = { dataDir, socket };

const deadlineSeconds = Flag.Int("deadline-seconds").pipe(
  Flag.withDescription("Seconds a node has to answer ready, migrations included (default: 60)"),
  Flag.filter(
    (seconds) => seconds > 0,
    () => "Expected a positive integer",
  ),
  Flag.optional,
);

const updateId = valued("update-id", "ID", "ID to record this under").pipe(Flag.optional);

const nodeFlags = {
  socket,
  dataDir: dataDir.pipe(Flag.optional),
  updateId,
  manifest: valued(
    "manifest",
    "FILE",
    "On the node's host: release manifest (manifest.json) to update to",
  ).pipe(Flag.optional),
  deadlineSeconds,
  container: node,
};

const restartFlags = { ...engineFlags, updateId, deadlineSeconds, container };

const resumeFlags = { ...engineFlags, deadlineSeconds };

const manifestTarget = Effect.fn("UpdateCommand.manifestTarget")(function* (file: string) {
  const manifest = yield* Releases.readManifest(file).pipe(
    Effect.catchTags({ ManifestUnreadable: (error) => usage(error.message) }),
  );
  const problem = Releases.unpinned(manifest);
  if (problem !== undefined) return yield* usage(`${file} is refused: ${problem}`);
  return Releases.targetOf(manifest);
});

export type Platform = (
  socketPath: string,
) => Layer.Layer<Host.Host | SelfContainers.SelfContainers | Logger.Logger>;

export const live: Platform = (socketPath) =>
  Layer.mergeAll(Host.layer(), SelfContainers.layer({ socketPath }), Logger.layer);

const report = Effect.fn("UpdateCommand.report")(function* (
  json: JsonSetting,
  record: UpdateRecord.UpdateRecord,
) {
  yield* print(json, record, describe);
  if (record.stage === "rolled_back") {
    return yield* OfflineFailed.make({
      detail: `update ${record.updateId} rolled back: ${record.failure ?? "no reason recorded"}`,
    });
  }
});

/** The updater names the call the disk refused. What brings the disk back is the same for each. */
const withDiskAdvice = <A, E extends { readonly message: string }, R>(
  updater: Effect.Effect<A, E, R>,
) =>
  Effect.mapError(updater, (error) => {
    const { message } = error;
    return !/\b(?:EIO|EROFS)\b/u.test(message) || message.includes(UpdateRecord.DISK_ADVICE)
      ? error
      : OfflineFailed.make({ detail: `${message}. ${UpdateRecord.DISK_ADVICE}` });
  });

/** Replaces the node on this host: with the release of `manifest`, or with the one it runs. */
const replace = Effect.fn("UpdateCommand.replace")(function* (
  json: JsonSetting,
  directory: string,
  args: Omit<Command.Command.Config.Infer<typeof restartFlags>, "dataDir" | "socket">,
  manifest?: string,
) {
  const target = manifest === undefined ? undefined : yield* manifestTarget(manifest);
  const record = yield* Updater.run({
    dataDir: directory,
    version: VERSION,
    updateId: Option.getOrUndefined(args.updateId),
    target,
    manifest,
    deadlineSeconds: Option.getOrUndefined(args.deadlineSeconds),
    container: args.container,
  }).pipe(withDiskAdvice);
  yield* report(json, record);
});

const updateHere = Effect.fn("UpdateCommand.updateHere")(function* (
  json: JsonSetting,
  args: Command.Command.Config.Infer<typeof nodeFlags>,
  manifest: string,
) {
  yield* refuseInsideNode("update node --manifest");
  if (Option.isNone(args.dataDir)) return yield* usage("pass the node's --data-dir");
  yield* replace(json, args.dataDir.value, args, manifest);
});

/** `alloco node restart`: an update to the release the node runs. */
export const restartCommand = (json: JsonSetting, platform: Platform) =>
  Command.make("restart", restartFlags, (args) =>
    refuseInsideNode("node restart").pipe(
      Effect.andThen(replace(json, args.dataDir, args)),
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the engine socket is a flag.
      Effect.provide(platform(args.socket)),
    ),
  ).pipe(
    Command.withDescription(
      "Make the node anew from the release it runs, so that settings which wait for a restart apply. Servers keep running, and it goes back if the new one does not start",
    ),
  );

const resumeUpdate = Effect.fn("UpdateCommand.resumeUpdate")(function* (
  json: JsonSetting,
  args: Command.Command.Config.Infer<typeof resumeFlags>,
) {
  yield* refuseInsideNode("update resume");
  const record = yield* Updater.resume({
    dataDir: args.dataDir,
    version: VERSION,
    deadlineSeconds: Option.getOrUndefined(args.deadlineSeconds),
  }).pipe(withDiskAdvice);
  yield* report(json, record);
});

const INSTALL_SCRIPT = "https://github.com/xpdustry/alloco/releases/latest/download/install.sh";

/** Runs the latest release's own installer, which checks what it downloads before it replaces it. */
const updateSelf = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* Config.String("HOME").pipe(Config.withDefault("/"));
  const real = (file: string) => fs.realPath(file).pipe(Effect.orElseSucceed(() => file));
  const running = yield* real(process.execPath);
  if (running !== (yield* real(path.join(home, ".local/bin/alloco")))) {
    return yield* OfflineFailed.make({
      detail: `${running} was not installed by \`install.sh --cli\`, so update it the way it was installed. On a node's host, \`alloco update node\` also replaces this command.`,
    });
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Read whole first, so a download that breaks off runs nothing.
  const script = `script=$(curl -fsSL --proto '=https' ${INSTALL_SCRIPT}) && bash -c "$script" install.sh --cli`;
  const code = yield* spawner.exitCode(
    ChildProcess.make("bash", ["-c", script], { stdout: "inherit", stderr: "inherit" }),
  );
  if (code !== 0) {
    return yield* OfflineFailed.make({ detail: "The CLI was not updated, and still works" });
  }
});

const showStatus = Effect.fn("UpdateCommand.showStatus")(function* (
  json: JsonSetting,
  directory: string,
) {
  const found = yield* UpdateRecord.read(directory);
  yield* print(json, Option.getOrNull(found), describe);
});

export const updateCommand = (json: JsonSetting, platform: Platform = live) =>
  Command.make("update").pipe(
    Command.withDescription("Update the node, or this CLI"),
    Command.withSubcommands([
      Command.make("node", nodeFlags, (args) =>
        Effect.gen(function* () {
          if (Option.isSome(args.manifest)) {
            return yield* updateHere(json, args, args.manifest.value).pipe(
              // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the engine socket is a flag.
              Effect.provide(platform(args.socket)),
            );
          }
          if (Option.isSome(args.deadlineSeconds) || Option.isSome(args.updateId)) {
            return yield* usage("--deadline-seconds and --update-id go with --manifest");
          }
          return yield* updateNode;
        }),
      ).pipe(
        Command.withDescription(
          "Have the node you are signed in to update itself. When it cannot, run this on its host with --manifest (exits 0 done, 1 rolled back or not finished)",
        ),
      ),
      Command.make("self", {}, () => updateSelf).pipe(
        Command.withDescription("Update this CLI to the latest release"),
      ),
      Command.make("resume", resumeFlags, (args) =>
        resumeUpdate(json, args).pipe(
          // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the engine socket is a flag.
          Effect.provide(platform(args.socket)),
        ),
      ).pipe(
        Command.withDescription(
          "End an interrupted update: finish with a version that was accepted, else go back (exits as node does)",
        ),
      ),
      Command.make("status", { dataDir }, (args) =>
        showStatus(json, args.dataDir).pipe(
          // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the host is this machine's.
          Effect.provide(Host.layer()),
        ),
      ).pipe(
        Command.withDescription("Show the current or last update or restart and what to do next"),
      ),
    ]),
  );
