import { Command, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { SelfContainers } from "#engine/SelfContainers.ts";
import * as SelfContainersLayer from "#engine/SelfContainers.ts";
import * as Host from "#host/Host.ts";
import * as Logger from "#observability/Logger.ts";
import * as Manifest from "#system/Manifest.ts";
import * as Updater from "#system/Updater.ts";
import * as UpdateRecord from "#system/UpdateRecord.ts";

import { OfflineFailed, usage } from "./Failure.ts";
import { dataDir, valued } from "./Flags.ts";
import { type InitCommand, liveInit, refuseInsideNode } from "./Init.ts";
import { fields, type JsonSetting, orDash, print, when } from "./Output.ts";

const STAGES: Record<UpdateRecord.Stage, { readonly means: string; readonly next: string }> = {
  running: {
    means: "the new version is being put in place and checked; only it may boot",
    next: "alloco update run: it goes on to done, or rolls back",
  },
  rolling_back: {
    means: "the new version is going and the store coming back; nothing may boot",
    next: "alloco update run: it finishes the rollback",
  },
  awaiting_previous: {
    means: "the store is back; the previous version has not answered ready yet",
    next: "fix what `docker logs` of the node shows, then alloco update run",
  },
  done: { means: "the new version answered ready for the settle period", next: "nothing" },
  rolled_back: {
    means: "the update failed; the previous version answered ready again when updated",
    next: "fix the failure, then start a new update",
  },
};

const describe = (record: UpdateRecord.UpdateRecord | null): ReadonlyArray<string> =>
  record === null
    ? ["no update recorded"]
    : fields([
        ["update", record.updateId],
        ["stage", record.stage],
        ["means", STAGES[record.stage].means],
        ["next", STAGES[record.stage].next],
        ["from", `${record.from.image} (${record.from.name}, ${record.from.containerId})`],
        ["to", `${record.to.version} (${record.to.image})`],
        ["digest", record.to.digest],
        ["backed up", record.backup === null ? "no" : "yes"],
        ["failure", orDash(record.failure)],
        ["updated", when(record.updatedAt)],
      ]);

const runFlags = {
  dataDir,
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
  settingsFile: valued(
    "settings-file",
    "PATH",
    "Launch settings path (default: <data-dir>/launch.json)",
  ).pipe(Flag.optional),
  deadlineSeconds: Flag.Int("deadline-seconds").pipe(
    Flag.withDescription("Seconds a node has to answer ready, migrations included (default: 60)"),
    Flag.filter(
      (seconds) => seconds > 0,
      () => "Expected a positive integer",
    ),
    Flag.withDefault(60),
  ),
  container: valued("container", "NAME", "Running node container name (default: alloco)").pipe(
    Flag.withDefault("alloco"),
  ),
  socket: valued(
    "socket",
    "PATH",
    "Docker socket path (or ALLOCO_DOCKER_SOCKET; default: /var/run/docker.sock)",
  ).pipe(
    Flag.withFallbackConfig(
      Config.NonEmptyString("ALLOCO_DOCKER_SOCKET").pipe(
        Config.withDefault("/var/run/docker.sock"),
      ),
    ),
  ),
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
) => Layer.Layer<Host.Host | SelfContainers | Logger.Logger>;

const live: Platform = (socketPath) =>
  Layer.mergeAll(Host.layer(), SelfContainersLayer.layer({ socketPath }), Logger.layer);

const runUpdate = Effect.fn("UpdateCommand.runUpdate")(function* (
  json: JsonSetting,
  args: RunArgs,
  init: InitCommand,
) {
  yield* refuseInsideNode(init, "alloco update run");
  const target = targetOf(args);
  if (Option.isNone(target)) {
    return yield* usage(
      "--target-image, --target-version, and --target-digest must be set together",
    );
  }
  if (Option.isSome(args.manifest) && target.value !== undefined) {
    return yield* usage("pass either --manifest or the --target-* flags, not both");
  }
  const record = yield* Updater.run({
    dataDir: args.dataDir,
    updateId: Option.getOrUndefined(args.updateId),
    target: Option.isSome(args.manifest)
      ? yield* manifestTarget(args.manifest.value)
      : target.value,
    settingsFile: Option.getOrElse(args.settingsFile, () => `${args.dataDir}/launch.json`),
    deadlineSeconds: args.deadlineSeconds,
    container: args.container,
  });
  yield* print(json, record, describe);
  if (record.stage === "rolled_back") {
    return yield* OfflineFailed.make({
      detail: `update ${record.updateId} rolled back: ${record.failure ?? "no reason recorded"}`,
    });
  }
});

export const updateCommand = (
  json: JsonSetting,
  platform: Platform = live,
  init: InitCommand = liveInit,
) =>
  Command.make("update").pipe(
    Command.withDescription("Update the node to a new image version offline"),
    Command.withSubcommands([
      Command.make("run", runFlags, (args) =>
        runUpdate(json, args, init).pipe(
          // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the engine socket is a flag.
          Effect.provide(platform(args.socket)),
        ),
      ).pipe(
        Command.withDescription(
          "Start or resume a node update (exits 0 done, 1 rolled back or not finished)",
        ),
      ),
      Command.make("status", { dataDir }, (args) =>
        UpdateRecord.read(args.dataDir).pipe(
          Effect.flatMap((record) => print(json, Option.getOrNull(record), describe)),
          // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the host is this machine's.
          Effect.provide(Host.layer()),
        ),
      ).pipe(Command.withDescription("Show the current or last recorded update from update.json")),
    ]),
  );
