import { VERSION } from "@alloco/contract";
import * as Logger from "@alloco/core/observability/Logger.ts";
import * as SelfContainers from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import * as Host from "@alloco/runtime/host/Host.ts";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Manifest from "../Manifest.ts";
import * as Updater from "../Updater.ts";
import * as UpdateRecord from "../UpdateRecord.ts";
import { OfflineFailed, usage } from "./Failure.ts";
import { dataDir, node, socket, valued } from "./Flags.ts";
import { refuseInsideNode } from "./Init.ts";
import { fields, type JsonSetting, orDash, print, when } from "./Output.ts";

const RESUME = "alloco update resume";

/** What can be done with an update, and the command for each way. */
const NEXT: Record<UpdateRecord.Next, ReadonlyArray<string>> = {
  none: ["nothing"],
  on: [`the new version was accepted, so it can only go on: \`${RESUME}\``],
  back: [`it is going back to the previous version, and only that is possible: \`${RESUME}\``],
  either: [
    `go on, or go back if the new version does not stay ready: \`${RESUME}\``,
    `go back to the previous version: \`${RESUME} --back\``,
  ],
  before: [`only the alloco that began it can finish it. See how: \`${RESUME}\``],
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
        ...NEXT[record.next].map((next) => ["next", next] as const),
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
  deadlineSeconds,
  container: node,
};

const resumeFlags = {
  ...engineFlags,
  deadlineSeconds,
  back: Flag.Boolean("back").pipe(
    Flag.withDescription("Go back to the previous version instead, while that is possible"),
    Flag.withDefault(false),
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
  const wanted = Option.isSome(args.manifest)
    ? yield* manifestTarget(args.manifest.value)
    : target.value;
  if (wanted === undefined) {
    return yield* usage("pass --manifest, or --target-image, --target-version and --target-digest");
  }
  const record = yield* Updater.run({
    dataDir: args.dataDir,
    version: VERSION,
    updateId: Option.getOrUndefined(args.updateId),
    target: { ...wanted, restart: args.restart },
    manifest: Option.getOrUndefined(args.manifest),
    deadlineSeconds: Option.getOrUndefined(args.deadlineSeconds),
    container: args.container,
  }).pipe(withDiskAdvice);
  yield* report(json, record);
});

const resumeUpdate = Effect.fn("UpdateCommand.resumeUpdate")(function* (
  json: JsonSetting,
  args: Command.Command.Config.Infer<typeof resumeFlags>,
) {
  yield* refuseInsideNode("update resume");
  const record = yield* Updater.resume({
    dataDir: args.dataDir,
    version: VERSION,
    deadlineSeconds: Option.getOrUndefined(args.deadlineSeconds),
    back: args.back,
  }).pipe(withDiskAdvice);
  yield* report(json, record);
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
      ).pipe(
        Command.withDescription("Show the current or last update or restart and what to do next"),
      ),
    ]),
  );
