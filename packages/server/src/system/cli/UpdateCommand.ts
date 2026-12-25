import * as Logger from "@alloco/core/observability/Logger.ts";
import type * as Engine from "@alloco/runtime/engine/Engine.ts";
import * as SelfContainers from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import * as Host from "@alloco/runtime/host/Host.ts";
import { Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import { HELPER, shellQuote } from "../InstallSettings.ts";
import * as Manifest from "../Manifest.ts";
import * as NodeEngine from "../NodeEngine.ts";
import * as ResumeCommand from "../ResumeCommand.ts";
import * as ShortenIds from "../ShortenIds.ts";
import * as Updater from "../Updater.ts";
import * as UpdateRecord from "../UpdateRecord.ts";
import { OfflineFailed, usage } from "./Failure.ts";
import { dataDir, node, socket, valued } from "./Flags.ts";
import { refuseInsideNode } from "./Init.ts";
import { fields, type JsonSetting, orDash, print, when } from "./Output.ts";

const STAGES: Record<UpdateRecord.Stage, { readonly means: string; readonly next: string }> = {
  running: {
    means: "the new version is being put in place and checked; only it may boot",
    next: "unless an updater still runs, resume it: the new version stays if it answers ready, else the previous one comes back with its database from before the update",
  },
  rolling_back: {
    means: "the new version is going and the store coming back; nothing may boot",
    next: "unless an updater still runs, resume it: it finishes the rollback",
  },
  awaiting_previous: {
    means: "the store is back; the previous version has not answered ready yet",
    next: `fix what \`${HELPER} logs\` shows, then resume it: it starts the previous version again`,
  },
  done: { means: "the new version answered ready for the settle period", next: "nothing" },
  rolled_back: {
    means: "the update failed; the previous version answered ready again when updated",
    next: "fix the failure, then start a new update",
  },
};

const describe = (
  record: UpdateRecord.UpdateRecord | null,
  resume?: string,
): ReadonlyArray<string> =>
  record === null
    ? ["no update recorded"]
    : fields([
        [record.kind === "restart" ? "restart" : "update", record.updateId],
        ["stage", record.stage],
        ["means", STAGES[record.stage].means],
        ["next", STAGES[record.stage].next],
        ...(resume === undefined ? [] : [["resume", resume] as const]),
        ["from", `${record.from.image} (${record.from.name}, ${record.from.containerId})`],
        ["to", `${record.to.version} (${record.to.image})`],
        ["digest", record.to.digest],
        ["backed up", record.backup === null ? "no" : "yes"],
        ["failure", orDash(record.failure)],
        ["updated", when(record.updatedAt)],
      ]);

const engineFlags = { dataDir, socket };

const deadlineSeconds = (otherwise: string) =>
  Flag.Int("deadline-seconds").pipe(
    Flag.withDescription(
      `Seconds a node has to answer ready, migrations included (default: ${otherwise})`,
    ),
    Flag.filter(
      (seconds) => seconds > 0,
      () => "Expected a positive integer",
    ),
    Flag.optional,
  );

const runFlags = {
  ...engineFlags,
  updateId: valued(
    "update-id",
    "ID",
    "Idempotency ID for this update (completed IDs are skipped)",
  ).pipe(Flag.optional),
  targetImage: valued("target-image", "IMG", "Target image pinned by digest").pipe(Flag.optional),
  targetVersion: valued("target-version", "VERSION", "Target version string").pipe(Flag.optional),
  targetDigest: valued("target-digest", "DIGEST", "Target image digest (sha256:...)").pipe(
    Flag.optional,
  ),
  manifest: valued(
    "manifest",
    "FILE",
    "Release manifest (manifest.json) instead of --target-* flags",
  ).pipe(Flag.optional),
  restart: Flag.Boolean("restart").pipe(
    Flag.withDescription(
      "Recreate the node with the image it runs (--target-* name it), so settings that apply on restart do; rolls back like an update",
    ),
    Flag.withDefault(false),
  ),
  settingsFile: valued(
    "settings-file",
    "PATH",
    "Launch settings path (default: <data-dir>/launch.json)",
  ).pipe(Flag.optional),
  deadlineSeconds: deadlineSeconds("60"),
  container: node,
};

const resumeFlags = {
  ...engineFlags,
  deadlineSeconds: deadlineSeconds("what the update was started with"),
};

type RunArgs = Command.Command.Config.Infer<typeof runFlags>;

const targetOf = (args: RunArgs) => {
  const parts = [args.targetImage, args.targetVersion, args.targetDigest];
  if (parts.every(Option.isNone)) return Option.some(undefined);
  if (
    Option.isSome(args.targetImage) &&
    Option.isSome(args.targetVersion) &&
    Option.isSome(args.targetDigest)
  ) {
    return Option.some({
      image: args.targetImage.value,
      version: args.targetVersion.value,
      digest: args.targetDigest.value,
    });
  }
  return Option.none();
};

const manifestTarget = Effect.fn("UpdateCommand.manifestTarget")(function* (file: string) {
  const manifest = yield* Manifest.read(file).pipe(
    Effect.catchTags({ ManifestUnreadable: (error) => usage(error.message) }),
  );
  const digestOf = (ref: string) => /@(sha256:[^@]+)$/u.exec(ref)?.[1];
  const unpinned = (name: string, ref: string) =>
    usage(`${file} names ${name} image ${ref}, which is not pinned by digest (@sha256:...)`);
  const image = manifest.images.alloco;
  const digest = digestOf(image);
  if (digest === undefined) return yield* unpinned("alloco", image);
  const gatewayImage = Manifest.imageOf(manifest.images.gateway);
  const builderImage = Manifest.imageOf(manifest.images.builder);
  if (gatewayImage !== undefined && digestOf(gatewayImage) === undefined) {
    return yield* unpinned("gateway", gatewayImage);
  }
  if (builderImage !== undefined && digestOf(builderImage) === undefined) {
    return yield* unpinned("builder", builderImage);
  }
  const target: Updater.Target = {
    image,
    version: manifest.version,
    digest,
    gatewayImage,
    builderImage,
  };
  return target;
});

export type Platform = (
  socketPath: string,
) => Layer.Layer<Host.Host | SelfContainers.SelfContainers | Logger.Logger>;

export const live: Platform = (socketPath) =>
  Layer.mergeAll(Host.layer(), SelfContainers.layer({ socketPath }), Logger.layer);

/** The engine `shorten-ids` stops and removes the servers with. */
export type Engines = (
  installation: string,
  socketPath: string,
) => Layer.Layer<Engine.Engine, never, Logger.Logger>;

export const liveEngine: Engines = (installation, socketPath) =>
  NodeEngine.layer(installation, { socketPath });

const report = Effect.fn("UpdateCommand.report")(function* (
  json: JsonSetting,
  record: UpdateRecord.UpdateRecord,
) {
  yield* print(json, record, (shown) => describe(shown));
  if (record.stage === "rolled_back") {
    return yield* OfflineFailed.make({
      detail: `update ${record.updateId} rolled back: ${record.failure ?? "no reason recorded"}`,
    });
  }
});

/** What resuming `record` is about to do, said before the wait for a node to answer. */
const resuming = ({ updateId, stage, to, backup, startedAt }: UpdateRecord.UpdateRecord) => {
  switch (stage) {
    case "running":
      return backup === null
        ? `resuming update ${updateId}: stopping the node, then starting ${to.version}`
        : `resuming update ${updateId}: checking ${to.version}. If it does not stay ready, the previous version comes back with its database from before the update (${when(startedAt)}), without any change made since`;
    case "rolling_back":
    case "awaiting_previous":
      return `resuming update ${updateId}: bringing the previous version back`;
    case "done":
    case "rolled_back":
      return `update ${updateId} already finished: nothing to resume`;
  }
};

const runUpdate = Effect.fn("UpdateCommand.runUpdate")(function* (
  json: JsonSetting,
  args: RunArgs,
) {
  yield* refuseInsideNode("update run");
  const target = targetOf(args);
  if (Option.isNone(target)) {
    return yield* usage(
      "--target-image, --target-version, and --target-digest must be set together",
    );
  }
  if (Option.isSome(args.manifest) && target.value !== undefined) {
    return yield* usage("pass either --manifest or the --target-* flags, not both");
  }
  if (args.restart && target.value === undefined) {
    return yield* usage(
      "--restart takes the running image as --target-image, --target-version and --target-digest",
    );
  }
  const record = yield* Updater.run({
    dataDir: args.dataDir,
    updateId: Option.getOrUndefined(args.updateId),
    target: Option.isSome(args.manifest)
      ? yield* manifestTarget(args.manifest.value)
      : target.value === undefined
        ? undefined
        : { ...target.value, restart: args.restart },
    settingsFile: Option.getOrElse(args.settingsFile, () => `${args.dataDir}/launch.json`),
    deadlineSeconds: Option.getOrUndefined(args.deadlineSeconds),
    container: args.container,
  });
  yield* report(json, record);
});

const resumeUpdate = Effect.fn("UpdateCommand.resumeUpdate")(function* (
  json: JsonSetting,
  args: Command.Command.Config.Infer<typeof resumeFlags>,
) {
  const found = yield* UpdateRecord.read(args.dataDir);
  if (Option.isNone(found)) {
    return yield* OfflineFailed.make({
      detail: `Nothing to resume: ${args.dataDir} records no update.`,
    });
  }
  const left = found.value;
  yield* refuseInsideNode("update resume", ResumeCommand.of(left));
  yield* Console.error(resuming(left));
  const record = yield* Updater.run({
    dataDir: args.dataDir,
    settingsFile: `${args.dataDir}/launch.json`,
    deadlineSeconds: Option.getOrUndefined(args.deadlineSeconds),
    container: left.from.name,
  });
  yield* report(json, record);
});

const showStatus = Effect.fn("UpdateCommand.showStatus")(function* (
  json: JsonSetting,
  directory: string,
) {
  const found = yield* UpdateRecord.read(directory);
  const record = Option.getOrNull(found);
  const resume =
    record === null || UpdateRecord.isFinal(record.stage) ? undefined : ResumeCommand.of(record);
  yield* print(json, record, (shown) => describe(shown, resume));
});

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

const changes = (plan: ShortenIds.Plan) =>
  `${plural(plan.organisations, "organisation")}, ${plural(plan.projects, "project")} and ${plural(plan.servers, "server")}`;

const goBack = (container: string, copy: ShortenIds.Copy) => [
  `Database backup: ${copy.dir}/${copy.backup}.db. To restore the long IDs after alloco restarts, follow these steps.`,
  "  Stop all running servers in the panel so they can save their state. Then run these commands on the host.",
  `  ${HELPER} stop ${shellQuote(container)}`,
  `  ${HELPER} clear --installation ${copy.installation}`,
  `  ${HELPER} recover restore-db --backups-dir ${shellQuote(copy.dir)} --backup ${copy.backup}`,
  `  ${startAgain(container)}`,
  "  Restoring this backup restarts previously running servers, deletes run logs and discards database changes since the backup.",
];

const startAgain = (container: string) => `${HELPER} start ${shellQuote(container)}`;

const leftLines = (container: string) => ({
  parked: () =>
    "IDs are now short, but some folders still need to move. alloco stays stopped. Run this command again to finish.",
  started: () =>
    "IDs are unchanged. alloco has restarted and will start the servers that were running.",
  stopped: () => `IDs are unchanged. To restart alloco, run ${startAgain(container)}`,
  unstarted: () =>
    `ID conversion finished, but alloco could not resume normal operation. Run ${startAgain(container)}`,
});

const OUTCOMES: Record<
  ShortenIds.Outcome,
  (done: ShortenIds.Shortened, container: string) => string
> = {
  nothing: () => "no long IDs to shorten",
  declined: () => "nothing was changed",
  moved: (_, container) =>
    `finished moving folders from the previous run. ${container} is running again`,
  shortened: (done, container) =>
    `shortened IDs for ${changes(done)}. ${container} is running again`,
};

const confirmed = Effect.fn("UpdateCommand.confirmed")(
  function* (plan: ShortenIds.Plan, yes: boolean) {
    yield* Console.error(
      `This will shorten IDs for ${changes(plan)}. Links and scripts using the old IDs will break. alloco and its servers will stop during the conversion. Previously running servers will restart afterwards.`,
    );
    if (yes) return true;
    yield* Console.error("Type yes to go on:");
    const stdio = yield* Stdio.Stdio;
    const answer = yield* stdio.stdin.pipe(Stream.decodeText, Stream.splitLines, Stream.runHead);
    return Option.getOrElse(answer, () => "").trim() === "yes";
  },
  Effect.orElseSucceed(() => false),
);

const shortenIds = Effect.fn("UpdateCommand.shortenIds")(function* (
  json: JsonSetting,
  args: {
    readonly dataDir: string;
    readonly container: string;
    readonly socket: string;
    readonly yes: boolean;
  },
  platform: Platform,
  engines: Engines,
) {
  yield* refuseInsideNode("update shorten-ids");
  const stdio = yield* Stdio.Stdio;
  const left = leftLines(args.container);
  const done = yield* ShortenIds.run({
    dataDir: args.dataDir,
    container: args.container,
    engine: (installation) => engines(installation, args.socket),
    confirm: (plan) => confirmed(plan, args.yes).pipe(Effect.provideService(Stdio.Stdio, stdio)),
    copied: (copy) =>
      Effect.forEach(goBack(args.container, copy), (line) => Console.error(line), {
        concurrency: 1,
        discard: true,
      }),
    left: (where) => Console.error(left[where]()),
  }).pipe(
    // Logs go to stderr: stdout holds the result alone, which --json keeps one object.
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the socket is the node's own.
    Effect.provide(Layer.provideMerge(Logger.stderrLayer, platform(args.socket))),
  );
  yield* print(json, done, (shown) => [OUTCOMES[shown.outcome](shown, args.container)]);
});

export const updateCommand = (
  json: JsonSetting,
  platform: Platform = live,
  engines: Engines = liveEngine,
) =>
  Command.make("update").pipe(
    Command.withDescription("Update the node to a new image version offline"),
    Command.withSubcommands([
      Command.make("run", runFlags, (args) =>
        runUpdate(json, args).pipe(
          // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the engine socket is a flag.
          Effect.provide(platform(args.socket)),
        ),
      ).pipe(
        Command.withDescription(
          "Start a node update (exits 0 done, 1 rolled back or not finished)",
        ),
      ),
      Command.make("resume", resumeFlags, (args) =>
        resumeUpdate(json, args).pipe(
          // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the engine socket is a flag.
          Effect.provide(platform(args.socket)),
        ),
      ).pipe(
        Command.withDescription(
          "Resume an interrupted update where it stopped, to done or rolled back (exits as run does)",
        ),
      ),
      Command.make("status", { dataDir }, (args) =>
        showStatus(json, args.dataDir).pipe(
          // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the host is this machine's.
          Effect.provide(Host.layer()),
        ),
      ).pipe(Command.withDescription("Show the current or last recorded update from update.json")),
      Command.make(
        "shorten-ids",
        {
          ...engineFlags,
          container: runFlags.container,
          yes: Flag.Boolean("yes").pipe(
            Flag.withDescription("Do not ask before stopping alloco and its servers"),
            Flag.withDefault(false),
          ),
        },
        (args) =>
          shortenIds(json, args, platform, engines).pipe(
            // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the host is this machine's.
            Effect.provide(Host.layer()),
          ),
      ).pipe(
        Command.withDescription(
          "Convert existing organisation, project and server IDs to short IDs offline",
        ),
      ),
    ]),
  );
