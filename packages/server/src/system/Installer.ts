/**
 * Installs or reconfigures an alloco node on a containerd host (`alloco install`). Dry runs only
 * read: they acquire no locks and change nothing on the host.
 */
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";

import { FileMode } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import type { EngineFailure } from "@alloco/runtime/engine/EngineErrors.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import {
  ImageId,
  REPLACES_LABEL,
  type SelfContainer,
  type SelfSpec,
} from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import type { HostGid, HostUid } from "@alloco/runtime/host/Ownership.ts";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as GatewayClaims from "#domains/GatewayClaims.ts";
import * as OfflineStore from "#store/OfflineStore.ts";
import * as Preflight from "#store/Preflight.ts";

import * as HostBinary from "./HostBinary.ts";
import * as InstallSettings from "./InstallSettings.ts";
import { imageOf, type Manifest } from "./Manifest.ts";
import {
  DEFAULT_SETTLE_SECONDS,
  holdUpdaterLock,
  lacking,
  monotonicMillis,
  nodeSpec,
  probeReady,
} from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

export interface InstallOptions {
  readonly image: string;
  /** `image` is the one the node runs, so its gateway and builder images stay. */
  readonly keepsImage: boolean;
  /** Manifest that supplied `image`; its version is verified against the image's OCI version label. */
  readonly manifest: Manifest | undefined;
  /**
   * Given on their own (a flag or its env), they win. Otherwise the manifest's, unless
   * `--reconfigure` keeps a node running another alloco image: then `launch.json`'s, its release's.
   */
  readonly builderImage: string | undefined;
  readonly gatewayImage: string | undefined;
  readonly nodeAddresses: string;
  readonly origins: string;
  readonly s3LoopbackOrigins: string;
  readonly addressPool: string;
  readonly httpPort: number | undefined;
  readonly httpsPort: number | undefined;
  readonly root: string;
  /** Host directory for the logs; the installed node's, or `${root}/logs`, when undefined. */
  readonly logDir: string | undefined;
  readonly name: string;
  /** The installed node's when undefined. */
  readonly port: number | undefined;
  readonly reconfigure: boolean;
  readonly dryRun: boolean;
  readonly containerdSocket: string;
  readonly owner: { readonly uid: HostUid; readonly gid: HostGid };
  readonly pollEvery?: Duration.Duration | undefined;
}

class InstallRefused extends Schema.TaggedError<InstallRefused>()("InstallRefused", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
/** Traversable but not listable, so a log shipper reaches the gateway's logs and nothing else. */
const ROOT_DIRECTORY = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { x: true },
  other: { x: true },
});
const READABLE_DIRECTORY = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });
const TITLE_LABEL = "org.opencontainers.image.title";
const VERSION_LABEL = "org.opencontainers.image.version";
const MAX_LAUNCH_BYTES = 1024 * 1024;
const MAX_BOOTSTRAP_BYTES = 1024;
const HEALTH_DEADLINE = Duration.seconds(90);
const DEFAULT_POLL = Duration.seconds(2);

interface Run extends InstallOptions {
  readonly port: number;
  readonly layout: InstallSettings.Layout;
}

const refuse = (detail: string) => Effect.fail(InstallRefused.make({ detail }));
const say = (line: string) => Console.error(line);
const warn = (line: string) => Console.error(`warning: ${line}`);
const require = (run: Run, problem: string) => (run.dryRun ? warn(problem) : refuse(problem));
const step = <E, R>(run: Run, what: string, change: Effect.Effect<unknown, E, R>) =>
  Effect.andThen(say(`+ ${what}`), run.dryRun ? Effect.void : Effect.asVoid(change));

/** The first Linux that maps users on the bind mounts of a user namespace's tmpfs. */
const OLDEST_KERNEL = [6, 3] as const;

const kernelProblem = (release: string) => {
  const [major = 0, minor = 0] = release.split(".").map((part) => Number.parseInt(part, 10));
  const [wantedMajor, wantedMinor] = OLDEST_KERNEL;
  return major > wantedMajor || (major === wantedMajor && minor >= wantedMinor)
    ? undefined
    : `Linux ${release} is too old. alloco needs Linux ${wantedMajor}.${wantedMinor} or newer.`;
};

/** Returns containerd's storage directory. */
const checkHost = Effect.fn("Installer.checkHost")(function* (run: Run) {
  const fs = yield* FileSystem.FileSystem;
  const containers = yield* SelfContainers;
  const cgroup2 = yield* fs.exists("/sys/fs/cgroup/cgroup.controllers");
  if (!cgroup2) yield* require(run, "cgroup v2 is not mounted at /sys/fs/cgroup");
  const kernel = kernelProblem(NodeOS.release());
  if (kernel !== undefined) yield* require(run, kernel);
  const found = yield* Effect.result(
    containers.version.pipe(
      Effect.andThen(containers.restartMonitor),
      Effect.andThen(containers.storageDir),
    ),
  );
  if (found._tag === "Success") return found.success;
  yield* require(run, `containerd at ${run.containerdSocket} cannot run alloco: ${found.failure.message}`);
  return "/var/lib/containerd";
});

const decodeLaunch = Schema.decodeUnknownOption(UpdateRecord.LaunchSettingsJson);

interface CurrentLaunch {
  readonly content: Uint8Array;
  readonly text: string;
  readonly settings: Option.Option<UpdateRecord.LaunchSettings>;
}

const currentLaunch = Effect.fn("Installer.currentLaunch")(function* ({
  layout,
}: Pick<Run, "layout">) {
  const host = yield* Host;
  const found = yield* host.readFile(layout.dataDir, "launch.json", {
    maxBytes: MAX_LAUNCH_BYTES,
  });
  return Option.map(found, ({ content }): CurrentLaunch => {
    const text = new TextDecoder().decode(content);
    return { content, text, settings: decodeLaunch(text) };
  });
});

/** Refuses to proceed while an update is in progress or `update.json` is unreadable. */
const checkNoUpdate = Effect.fn("Installer.checkNoUpdate")(function* (dataDir: string) {
  const file = `${dataDir}/update.json`;
  const found = yield* UpdateRecord.read(dataDir).pipe(
    Effect.catchTags({
      UpdateRecordUnreadable: (error) =>
        refuse(
          error.isDiskError
            ? error.message
            : `Cannot read the update record ${file}. Repair or remove it first.`,
        ),
    }),
  );
  if (Option.isNone(found)) return;
  const { stage } = found.value;
  if (!(yield* UpdateRecord.isSettled(dataDir, found.value))) {
    return yield* refuse(
      `Update stage is ${stage} in ${file}. Run \`alloco update resume\` to finish it first.`,
    );
  }
  yield* say(`update record: ${stage}`);
});

const repositoryOf = (ref: string) => {
  const slash = ref.lastIndexOf("/");
  const colon = ref.lastIndexOf(":");
  return colon > slash ? ref.slice(0, colon) : ref;
};

// The installer does not have registry credentials; private images must be pulled on the host first.
const localImage = Effect.fn("Installer.localImage")(function* (run: Run, ref: string) {
  const containers = yield* SelfContainers;
  const local = yield* containers.inspectImage(ref);
  if (Option.isSome(local)) return local.value;
  const quoted = InstallSettings.shellQuote(ref);
  yield* step(run, `pull ${quoted}`, containers.pullImage(ref)).pipe(
    Effect.catch((error) =>
      refuse(
        `Cannot pull ${ref}: ${error.message}. Pull a private image on the host first (ctr -n alloco images pull --user USER ${quoted}), then run install.sh again.`,
      ),
    ),
  );
  const pulled = yield* containers.inspectImage(ref);
  if (Option.isNone(pulled)) return yield* refuse(`image ${ref} is not here after its pull`);
  return pulled.value;
});

/**
 * Pins `ref` to `repo@sha256:...` when the engine has a repo digest, otherwise to the local image
 * ID. Keeps explicit digests verbatim and skips pinning in dry runs.
 */
const pin = Effect.fn("Installer.pin")(function* (run: Run, ref: string) {
  if (run.dryRun) return ref;
  const found = yield* localImage(run, ref);
  if (ref.includes("@sha256:")) return ref;
  const repo = repositoryOf(ref);
  return found.repoDigests.find((digest) => digest.startsWith(`${repo}@sha256:`)) ?? found.id;
});

const imageIdOf = Effect.fn("Installer.imageIdOf")(function* (ref: string) {
  const containers = yield* SelfContainers;
  const found = yield* containers.inspectImage(ref);
  if (Option.isNone(found)) return yield* refuse(`image ${ref} is gone`);
  return found.value;
});

const checkVersion = Effect.fn("Installer.checkVersion")(function* (run: Run, pinned: string) {
  if (run.dryRun || run.manifest === undefined || run.image !== run.manifest.images.alloco) return;
  const labelled = (yield* imageIdOf(pinned)).labels[VERSION_LABEL];
  if (labelled !== run.manifest.version) {
    return yield* refuse(
      `${run.image} is version ${labelled ?? "unlabelled"}, not ${run.manifest.version} as its manifest says`,
    );
  }
});

/** The name a node's replacement has until the node is removed. */
const nextOf = (name: string) => `${name}-next`;

const isReplacementOf =
  (name: string) =>
  ({ labels }: SelfContainer) =>
    labels[REPLACES_LABEL] === name;

/** The replacement that an interrupted reconfiguration of `name` left. */
const unfinishedOf = Effect.fn("Installer.unfinishedOf")(function* (name: string) {
  const containers = yield* SelfContainers;
  const found = yield* containers.inspect(nextOf(name));
  return Option.filter(found, isReplacementOf(name));
});

/** The node called `name`, or its replacement when a reconfiguration died between the two. */
export const findNode = Effect.fn("Installer.findNode")(function* (name: string) {
  const containers = yield* SelfContainers;
  const found = yield* containers.inspect(name);
  return Option.isSome(found) ? found : yield* unfinishedOf(name);
});

const existingNode = Effect.fn("Installer.existingNode")(function* (run: Run) {
  if (run.dryRun) return Option.none<SelfContainer>();
  const found = yield* findNode(run.name);
  if (Option.isSome(found)) {
    const title = found.value.labels[TITLE_LABEL];
    // Refuse non-alloco containers because --reconfigure removes them and runs their image with SYS_ADMIN on the host network.
    if (title !== "alloco") {
      return yield* refuse(
        `Container ${run.name} is not an alloco node (image title: ${title === undefined || title === "" ? "none" : title}). Choose another --name or remove that container.`,
      );
    }
  }
  return found;
});

const portHeld = (port: number) =>
  Effect.callback<boolean>((resume) => {
    const server = NodeNet.createServer();
    server.once("error", (error: NodeJS.ErrnoException) =>
      resume(Effect.succeed(error.code === "EADDRINUSE")),
    );
    server.listen(port, "127.0.0.1", () => server.close(() => resume(Effect.succeed(false))));
  });

/** Checks that 127.0.0.1:`port` is free unless the currently running node already binds it. */
const checkPort = Effect.fn("Installer.checkPort")(function* (
  run: Run,
  node: Option.Option<SelfContainer>,
) {
  const nodePort = Option.map(
    Option.filter(node, (found) => found.running),
    (found) => found.env["ALLOCO_PORT"] ?? String(InstallSettings.DEFAULT_PORT),
  );
  const moving =
    Option.isNone(nodePort) || (run.reconfigure && nodePort.value !== String(run.port));
  if (moving && (yield* portHeld(run.port))) {
    yield* require(run, `127.0.0.1:${run.port} is already in use: pick another --port`);
  }
});

const checkGatewayPorts = Effect.fn("Installer.checkGatewayPorts")(function* (
  run: Run,
  launch: UpdateRecord.LaunchSettings,
) {
  const fs = yield* FileSystem.FileSystem;
  const ports = InstallSettings.launchPorts(launch);
  if (Result.isFailure(ports)) return yield* refuse(ports.failure);
  const database = `${run.layout.dataDir}/${Preflight.DATABASE}`;
  if (!(yield* fs.exists(database))) return;
  const claimed = yield* OfflineStore.read(database, GatewayClaims.claimOn(ports.success)).pipe(
    Effect.catchTags({
      StoreError: ({ message }) =>
        Effect.as(
          say(
            `Cannot read which ports the servers publish: ${message}. The node checks them when it starts.`,
          ),
          Option.none(),
        ),
    }),
  );
  if (Option.isSome(claimed)) return yield* refuse(claimed.value.message);
});

const decodeImageId = Schema.decodeEffect(ImageId);
const encodePretty = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));
const encodeLaunch = Schema.encodeEffect(UpdateRecord.LaunchSettingsJson);

const differences = (current: string, wanted: string) => {
  const before = current.split("\n");
  const after = wanted.split("\n");
  return [
    ...before.filter((line) => !after.includes(line)).map((line) => `- ${line}`),
    ...after.filter((line) => !before.includes(line)).map((line) => `+ ${line}`),
  ];
};

/**
 * The gateway and builder images to set. A node `--reconfigure` keeps on another alloco image (an
 * update moved it past the manifest) keeps its release's, which `launch.json` holds.
 */
const releaseImages = Effect.fn("Installer.releaseImages")(function* (
  run: Run,
  node: Option.Option<SelfContainer>,
  pinned: string,
  env: Readonly<Record<string, string>> | undefined,
) {
  const keepsOther =
    run.keepsImage ||
    (run.reconfigure &&
      Option.isSome(node) &&
      node.value.imageId !== (yield* imageIdOf(pinned)).id);
  if (!keepsOther) {
    return {
      gateway: run.gatewayImage ?? imageOf(run.manifest?.images.gateway),
      builder: run.builderImage ?? imageOf(run.manifest?.images.builder),
    };
  }
  if (!run.keepsImage && (run.gatewayImage === undefined || run.builderImage === undefined)) {
    yield* say(
      `container ${run.name} runs another release than ${pinned}: keeping its gateway and builder images where no flag names them`,
    );
  }
  // The node still has them when `launch.json` is lost.
  const kept = env ?? Option.getOrUndefined(node)?.env;
  return {
    gateway: run.gatewayImage ?? kept?.["ALLOCO_GATEWAY_IMAGE"],
    builder: run.builderImage ?? kept?.["ALLOCO_BUILDER_IMAGE"],
  };
});

const planLaunch = Effect.fn("Installer.planLaunch")(function* (
  run: Run,
  wanted: UpdateRecord.LaunchSettings,
  found: Option.Option<CurrentLaunch>,
) {
  const file = run.layout.launchFile;
  if (Option.isNone(found)) return { write: true, previous: undefined };
  const { text, settings: current } = found.value;
  if (Option.isSome(current) && NodeUtil.isDeepStrictEqual(current.value, wanted)) {
    yield* say(`${file}: unchanged`);
    return { write: false, previous: undefined };
  }
  if (!run.reconfigure) {
    const shown = Option.isSome(current) ? yield* encodePretty(current.value) : text;
    const desired = yield* encodePretty(wanted);
    for (const line of differences(shown, desired)) yield* say(line);
    yield* require(run, `${file} holds other settings: run again with --reconfigure to replace them`);
  }
  return { write: true, previous: found.value.content };
});

const writeLaunch = Effect.fn("Installer.writeLaunch")(function* (
  run: Run,
  text: string,
  previous: Uint8Array | undefined,
) {
  const host = yield* Host;
  const dir = run.layout.dataDir;
  if (previous !== undefined) {
    yield* step(
      run,
      `back up ${run.layout.launchFile} to launch.json.previous`,
      host.writeFileAt(dir, "launch.json.previous", previous, { mode: PRIVATE_FILE }),
    );
  }
  yield* step(
    run,
    `write ${run.layout.launchFile}`,
    host.writeFileAt(dir, "launch.json", new TextEncoder().encode(`${text}\n`), {
      mode: PRIVATE_FILE,
    }),
  );
});

/** Before the node starts, so its commands are there when it does not. */
const placeBinary = Effect.fn("Installer.placeBinary")(function* (
  run: Run,
  node: Option.Option<SelfContainer>,
  pinned: string,
) {
  const { binary, binDir } = run.layout;
  const placed = Effect.gen(function* () {
    const image = Option.isSome(node)
      ? yield* decodeImageId(node.value.imageId)
      : (yield* imageIdOf(pinned)).id;
    yield* HostBinary.place(binDir, image);
  });
  yield* step(run, `write ${binary}`, placed);
});

/** Preserves an existing directory's mode because `--root` or `--log-dir` may be shared, such as `/srv`. */
const makeShared = Effect.fn("Installer.makeShared")(function* (
  run: Run,
  dir: string,
  mode: FileMode.FileMode,
) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* Host;
  if (!(yield* fs.exists(dir))) {
    yield* step(
      run,
      `mkdir -p -m ${FileMode.toOctal(mode)} ${InstallSettings.shellQuote(dir)}`,
      Effect.andThen(
        fs.makeDirectory(dir, { recursive: true }),
        host.ensureVolumeDir(dir, { ...run.owner, mode }),
      ),
    );
  }
});

const makeRoot = (run: Run) => makeShared(run, run.root, ROOT_DIRECTORY);

const makeDirectory = (run: Run, dir: string, mode: FileMode.FileMode = PRIVATE_DIRECTORY) =>
  Effect.flatMap(Host, (host) =>
    step(
      run,
      `install -d -m ${FileMode.toOctal(mode)} -o root -g root ${InstallSettings.shellQuote(dir)}`,
      host.ensureVolumeDir(dir, { ...run.owner, mode }),
    ),
  );

const dataDirOf = (node: Option.Option<SelfContainer>) =>
  Option.flatMapNullishOr(node, (found) => found.env["ALLOCO_DATA_DIR"]);

/**
 * Collects the data directories whose `updater.lock` and `update.json` must be locked: both the
 * target root and any previous root the existing node still binds, sorted for consistent lock order.
 */
const dataDirsOf = Effect.fn("Installer.dataDirsOf")(function* (
  run: Run,
  node: Option.Option<SelfContainer>,
) {
  const fs = yield* FileSystem.FileSystem;
  const current = dataDirOf(node);
  if (Option.isNone(current) || current.value === run.layout.dataDir) return [run.layout.dataDir];
  if (!(yield* fs.exists(current.value))) {
    return yield* refuse(
      `Cannot lock updates for ${run.name}. Its data directory ${current.value} does not exist. Mount it, or remove that container first.`,
    );
  }
  return [run.layout.dataDir, current.value].toSorted();
});

/** Acquires `updater.lock` for each directory in sorted order for the install scope; dry runs take no locks. */
const lockUpdates = Effect.fn("Installer.lockUpdates")(function* (
  run: Run,
  dataDirs: ReadonlyArray<string>,
) {
  if (run.dryRun) return;
  for (const dataDir of dataDirs) {
    if (dataDir === run.layout.dataDir) {
      yield* makeRoot(run);
      yield* makeDirectory(run, dataDir);
    }
    yield* holdUpdaterLock(dataDir).pipe(
      Effect.catchTags({
        LockHeld: () =>
          refuse(`An update or install is using ${dataDir}/updater.lock. Wait for it to finish.`),
      }),
    );
  }
});

/** Re-inspects the node container after acquiring locks to catch a concurrent update that moved its data directory. */
const lockedNode = Effect.fn("Installer.lockedNode")(function* (
  run: Run,
  dataDirs: ReadonlyArray<string>,
) {
  const node = yield* existingNode(run);
  const dataDir = dataDirOf(node);
  if (Option.isSome(dataDir) && !dataDirs.includes(dataDir.value)) {
    return yield* refuse(
      `Container ${run.name} moved to ${dataDir.value} during installation. Run the install again.`,
    );
  }
  for (const dir of dataDirs) yield* checkNoUpdate(dir);
  if (run.reconfigure && Option.isSome(node)) {
    const containers = yield* SelfContainers;
    const next = nextOf(run.name);
    const taken = yield* containers.inspect(next);
    if (Option.isSome(taken) && !isReplacementOf(run.name)(taken.value)) {
      return yield* refuse(
        `${next} is the name a reconfiguration of ${run.name} needs, and another container has it. Rename that one: \`${run.layout.binary} node rename ${next} NAME\`. Nothing changed.`,
      );
    }
  }
  if (Option.isSome(node) && node.value.name !== run.name) {
    const containers = yield* SelfContainers;
    yield* step(
      run,
      `rename container ${node.value.name} to ${run.name}`,
      containers.rename(node.value.id, run.name),
    );
  }
  return node;
});

const makeDirectories = Effect.fn("Installer.makeDirectories")(function* (run: Run) {
  yield* makeRoot(run);
  if (run.logDir !== undefined) yield* makeShared(run, run.logDir, READABLE_DIRECTORY);
  for (const { path, readable } of InstallSettings.ownDirectories(run.layout)) {
    const mode = readable ? READABLE_DIRECTORY : PRIVATE_DIRECTORY;
    if (run.dryRun || path !== run.layout.dataDir) yield* makeDirectory(run, path, mode);
  }
});

interface Image {
  readonly ref: string;
  readonly digest: string | undefined;
}

const shownRun = (spec: Omit<SelfSpec, "image">, image: string) => [
  `+ run ${InstallSettings.shellQuote(image)} as container ${spec.name}, restarted ${spec.restartPolicy}`,
  ...spec.mounts.map(
    ({ source, target, readOnly }) => `    ${source} at ${target}${readOnly ? ", read-only" : ""}`,
  ),
  ...Object.entries(spec.env).map(
    ([key, value]) => `    ${InstallSettings.shellQuote(`${key}=${value}`)}`,
  ),
];

interface Placed {
  readonly id: ContainerId;
  readonly restarts: number;
  readonly logOffset: number;
}

const logSize = Effect.fn("Installer.logSize")(
  function* (file: string) {
    const host = yield* Host;
    const path = yield* Path.Path;
    const info = yield* host.statPath(path.dirname(file), path.basename(file));
    return Option.isSome(info) ? info.value.size : 0;
  },
  Effect.orElseSucceed(() => Number.POSITIVE_INFINITY),
);

/** Puts a container made from `spec` in the place of `old`. One of the two exists at every moment. */
const swapNode = Effect.fn("Installer.swapNode")(function* (
  run: Run,
  spec: SelfSpec,
  old: SelfContainer,
) {
  const containers = yield* SelfContainers;
  const unfinished = yield* unfinishedOf(run.name);
  if (Option.isSome(unfinished)) yield* containers.remove(unfinished.value.id);
  const created = yield* containers.create({
    ...spec,
    name: nextOf(run.name),
    labels: { ...spec.labels, [REPLACES_LABEL]: run.name },
  });
  yield* step(run, `remove container ${run.name}`, containers.remove(old.id));
  yield* containers.rename(created, run.name);
  return created;
});

const runNode = Effect.fn("Installer.runNode")(function* (
  run: Run,
  launch: UpdateRecord.LaunchSettings,
  image: Image,
  id: Effect.Effect<ImageId, InstallRefused | Schema.SchemaError | EngineFailure, SelfContainers>,
  replaced?: SelfContainer,
) {
  const containers = yield* SelfContainers;
  if (run.dryRun) {
    const planned = nodeSpec(launch, { id: image.ref, digest: image.digest });
    for (const line of shownRun(planned, image.ref)) yield* say(line);
    return undefined;
  }
  const spec = nodeSpec(launch, { id: yield* id, digest: image.digest });
  for (const line of shownRun(spec, image.ref)) yield* say(line);
  const created =
    replaced === undefined ? yield* containers.create(spec) : yield* swapNode(run, spec, replaced);
  yield* containers.start(created);
  const placed: Placed = { id: created, restarts: 0, logOffset: 0 };
  return placed;
});

const digestOf = (ref: string) =>
  ref.includes("@") ? ref.slice(ref.lastIndexOf("@") + 1) : undefined;

const placeNode = Effect.fn("Installer.placeNode")(function* (
  run: Run,
  launch: UpdateRecord.LaunchSettings,
  node: Option.Option<SelfContainer>,
  pinned: string,
) {
  const containers = yield* SelfContainers;
  if (Option.isNone(node)) {
    return yield* runNode(
      run,
      launch,
      { ref: pinned, digest: digestOf(pinned) },
      Effect.map(imageIdOf(pinned), (found) => found.id),
    );
  }
  const found = node.value;
  if (run.reconfigure) {
    // Preserve the running node's image because an update may have moved it past --image.
    const kept = found.env["ALLOCO_IMAGE"] ?? found.image;
    const keptId = yield* decodeImageId(found.imageId);
    if (kept !== pinned) yield* say(`container ${run.name}: keeping its image ${kept}`);
    return yield* runNode(
      run,
      launch,
      { ref: kept, digest: found.env["ALLOCO_IMAGE_DIGEST"] },
      Effect.succeed(keptId),
      found,
    );
  }
  const logOffset = yield* logSize(found.logPath);
  if (!found.running) {
    if (found.restartPolicy !== "always") {
      yield* step(
        run,
        `restart container ${run.name} after a crash or a reboot`,
        containers.setRestartPolicy(found.id, "always"),
      );
    }
    yield* step(run, `start container ${run.name}`, containers.start(found.id));
    return run.dryRun ? undefined : { id: found.id, restarts: 0, logOffset };
  }
  yield* say(`container ${run.name}: already running`);
  const isKept = found.watched && found.restartPolicy === "always";
  if (!isKept) {
    yield* step(
      run,
      `restart container ${run.name} after a crash or a reboot`,
      containers.setRestartPolicy(found.id, "always"),
    );
  }
  const placed: Placed | undefined = run.dryRun
    ? undefined
    : { id: found.id, restarts: isKept ? found.restartCount : 0, logOffset };
  const pinnedId = (yield* imageIdOf(pinned)).id;
  if (found.imageId !== pinnedId) {
    yield* warn(
      `container ${run.name} runs another image: change versions with \`alloco update run\``,
    );
  }
  return placed;
});

const checkPlaced = Effect.fn("Installer.checkPlaced")(function* (run: Run, placed: Placed) {
  const containers = yield* SelfContainers;
  const found = yield* containers.inspect(placed.id);
  const logs = `see \`${run.layout.binary} node logs ${run.name}\``;
  if (Option.isNone(found) || found.value.name !== run.name) {
    return yield* refuse(`container ${run.name} (${placed.id}) is gone: ${logs}`);
  }
  if (!found.value.running) return yield* refuse(`container ${run.name} exited: ${logs}`);
  return found.value;
});

const bootRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      message: Schema.Literal("boot.refused"),
      annotations: Schema.Struct({ reason: Schema.String }),
    }),
  ),
);

const lastRefusal = Effect.fn("Installer.lastRefusal")(function* (
  node: SelfContainer,
  placed: Placed,
) {
  if (!node.restarting && node.restartCount <= placed.restarts) return "";
  const file = node.logPath;
  const host = yield* Host;
  const path = yield* Path.Path;
  const size = yield* logSize(file);
  const offset = Math.max(placed.logOffset, size - 64 * 1024);
  if (offset >= size) return "";
  const tail = host.streamFile(path.dirname(file), path.basename(file), {
    size,
    grown: "cut",
    range: { offset, length: size - offset },
  });
  const text = yield* Stream.mkString(Stream.decodeText(tail)).pipe(Effect.orElseSucceed(() => ""));
  for (const line of text.split("\n").reverse()) {
    const refusal = bootRefusal(line);
    if (Option.isSome(refusal)) return `. Last boot refusal: ${refusal.value.annotations.reason}`;
  }
  return "";
});

const bootstrapCodeOf = Effect.fn("Installer.bootstrapCodeOf")(function* (run: Run) {
  const host = yield* Host;
  const found = yield* host
    .readFile(run.layout.dataDir, "bootstrap.code", { maxBytes: MAX_BOOTSTRAP_BYTES })
    .pipe(Effect.orElseSucceed(() => Option.none()));
  return Option.filter(
    Option.map(found, ({ content }) => new TextDecoder().decode(content).trim()),
    (code) => code !== "",
  );
});

const unready = Effect.fn("Installer.unready")(function* (
  run: Run,
  node: SelfContainer,
  left: number,
) {
  if (node.restarting) return "the container is restarting";
  const answer = yield* probeReady(`http://127.0.0.1:${run.port}`, Duration.millis(left));
  if (Option.isNone(answer)) return "it did not answer";
  if (answer.value.readyId !== undefined && answer.value.readyId !== Crypto.sha256Hex(node.id)) {
    return `another node answered on port ${run.port}`;
  }
  if (!answer.value.ready) return lacking(answer.value);
  return undefined;
});

const awaitReady = Effect.fn("Installer.awaitReady")(function* (run: Run, placed: Placed) {
  const deadline = (yield* monotonicMillis) + Duration.toMillis(HEALTH_DEADLINE);
  const settle = DEFAULT_SETTLE_SECONDS * 1000;
  let seen = "it never answered";
  let since: { at: number; restarts: number } | undefined;
  yield* say("waiting for the node to answer ready");
  // oxlint-disable-next-line alloco/no-span-around-loop -- ends at its deadline, a few minutes at most.
  for (;;) {
    const node = yield* checkPlaced(run, placed);
    if (node.restarting || since?.restarts !== node.restartCount) since = undefined;
    const now = yield* monotonicMillis;
    if (now >= deadline && since === undefined) {
      seen += yield* lastRefusal(node, placed);
      break;
    }
    const end = since === undefined ? deadline : Math.max(deadline, since.at + settle);
    const problem = yield* unready(run, node, Math.max(end - now, 1000));
    if (problem !== undefined) {
      seen = problem;
      since = undefined;
    } else {
      const after = yield* checkPlaced(run, placed);
      const at = yield* monotonicMillis;
      seen = `it did not stay ready for ${DEFAULT_SETTLE_SECONDS}s without restarting`;
      if (after.restarting || after.restartCount !== node.restartCount) since = undefined;
      else if (since === undefined) since = { at, restarts: node.restartCount };
      else if (at - since.at >= settle) return;
    }
    yield* Effect.sleep(run.pollEvery ?? DEFAULT_POLL);
  }
  return yield* refuse(
    `The node is not ready after ${Duration.format(HEALTH_DEADLINE)} (${seen}). Check \`${run.layout.binary} node logs ${run.name}\`.`,
  );
});

export const install = Effect.fn("Installer.install")(function* (options: InstallOptions) {
  const installed = yield* currentLaunch({ layout: InstallSettings.layoutOf(options.root) });
  const kept = InstallSettings.keptPlaces(
    Option.getOrUndefined(Option.flatMap(installed, ({ settings }) => settings))?.env,
  );
  const run: Run = {
    ...options,
    port: options.port ?? kept.port,
    layout: InstallSettings.layoutOf(options.root, options.logDir ?? kept.logDir),
  };
  if (run.dryRun) yield* say("dry run: every step is only shown");
  const storageDir = yield* checkHost(run);
  const found = yield* existingNode(run);
  const dataDirs = yield* dataDirsOf(run, found);
  yield* lockUpdates(run, dataDirs);
  const node = yield* lockedNode(run, dataDirs);
  yield* checkPort(run, node);

  yield* say("resolving images");
  const pinned = yield* pin(run, run.image);
  const current = yield* currentLaunch(run);
  const currentEnv = Option.getOrUndefined(
    Option.flatMap(current, ({ settings }) => settings),
  )?.env;
  const release = yield* releaseImages(run, node, pinned, currentEnv);
  const builderImage = release.builder === undefined ? undefined : yield* pin(run, release.builder);
  const gatewayImage = release.gateway === undefined ? undefined : yield* pin(run, release.gateway);
  yield* checkVersion(run, pinned);

  const launch = InstallSettings.launchSettingsOf(
    { ...run, builderImage, gatewayImage, storageDir },
    currentEnv,
  );
  if (InstallSettings.holdsControl(launch)) return yield* refuse("control character in a setting");
  yield* checkGatewayPorts(run, launch);
  const text = yield* encodeLaunch(launch);
  const plan = yield* planLaunch(run, launch, current);

  yield* makeDirectories(run);
  if (plan.write) yield* writeLaunch(run, text, plan.previous);
  yield* placeBinary(run, node, pinned);
  const placed = yield* placeNode(run, launch, node, pinned);
  if (placed === undefined) return text;
  yield* awaitReady(run, placed);
  const bootstrapCode = yield* bootstrapCodeOf(run);
  for (const line of InstallSettings.closingWords(run, Option.getOrUndefined(bootstrapCode))) {
    yield* say(line);
  }
  return text;
}, Effect.scoped);
