/**
 * Installs or reconfigures an alloco node container on a Docker host (`alloco install`).
 *
 * Host files are accessed under `hostPrefix` when running inside `install.sh`'s container, while
 * paths written to `launch.json` and container binds remain unprefixed host paths. Dry runs
 * perform only read-only checks and never acquire locks or mutate the host.
 */
import * as NodeNet from "node:net";
import * as NodeUtil from "node:util";

import { FileMode } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { EngineFailure } from "#engine/Errors.ts";
import type { ContainerId } from "#engine/Objects.ts";
import {
  API_VERSION,
  apiAtLeast,
  ImageId,
  type SelfContainer,
  SelfContainers,
  type SelfSpec,
} from "#engine/SelfContainers.ts";
import { Host } from "#host/Host.ts";
import type { HostGid, HostUid } from "#host/Ownership.ts";

import * as InstallSettings from "./InstallSettings.ts";
import { imageOf, type Manifest } from "./Manifest.ts";
import { holdUpdaterLock, lacking, nodeSpec, probeReady } from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

export interface InstallOptions {
  readonly image: string;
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
  readonly usernsOffset: string | undefined;
  readonly root: string;
  /** Host directory for the gateway's logs; `${root}/logs` when undefined. */
  readonly logDir: string | undefined;
  readonly name: string;
  readonly port: number;
  readonly reconfigure: boolean;
  readonly dryRun: boolean;
  /** Mount prefix for host paths inside the installer container (`""` when running directly on the host). */
  readonly hostPrefix: string;
  readonly dockerSocket: string;
  readonly owner: { readonly uid: HostUid; readonly gid: HostGid };
  readonly healthDeadline?: Duration.Duration | undefined;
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
const DEFAULT_HEALTH_DEADLINE = Duration.seconds(90);
const DEFAULT_POLL = Duration.seconds(2);

interface Run extends InstallOptions {
  readonly layout: InstallSettings.Layout;
  readonly at: (path: string) => string;
}

const refuse = (detail: string) => Effect.fail(InstallRefused.make({ detail }));
const say = (line: string) => Console.error(line);
const warn = (line: string) => Console.error(`warning: ${line}`);
const require = (run: Run, problem: string) => (run.dryRun ? warn(problem) : refuse(problem));
const step = <E, R>(run: Run, what: string, change: Effect.Effect<unknown, E, R>) =>
  Effect.andThen(say(`+ ${what}`), run.dryRun ? Effect.void : Effect.asVoid(change));

/**
 * Checks host cgroup v2 and Docker Engine compatibility.
 * Queries unversioned `/version` before `/info` because older daemons still answer `/version`.
 */
const checkHost = Effect.fn("Installer.checkHost")(function* (run: Run) {
  const fs = yield* FileSystem.FileSystem;
  const containers = yield* SelfContainers;
  const cgroup2 = yield* fs.exists(run.at("/sys/fs/cgroup/cgroup.controllers"));
  if (!cgroup2) yield* require(run, "cgroup v2 is not mounted at /sys/fs/cgroup");
  const version = yield* Effect.result(containers.version);
  if (version._tag === "Failure") {
    yield* require(run, `the Docker daemon is not reachable at ${run.dockerSocket}: ${version.failure.message}`);
    return undefined;
  }
  const { version: server, apiVersion } = version.success;
  if (!apiAtLeast(apiVersion)) {
    yield* require(run, `Docker ${server} speaks engine API ${apiVersion}; alloco needs API ${API_VERSION} or newer: upgrade Docker Engine`);
    return undefined;
  }
  const info = yield* Effect.result(containers.info);
  if (info._tag === "Failure") {
    yield* require(run, `Docker ${server} does not say what it runs on: ${info.failure.message}`);
    return undefined;
  }
  if (info.success.cgroupVersion !== "2") {
    yield* require(run, `Docker does not run on cgroup v2 (CgroupVersion ${info.success.cgroupVersion})`);
  }
  return info.success;
});

const usernsOffsetOf = Effect.fn("Installer.usernsOffsetOf")(function* (
  run: Run,
  securityOptions: ReadonlyArray<string>,
) {
  const remapped = securityOptions.some((option) => option.split(",").includes("name=userns"));
  if (!remapped || run.usernsOffset !== undefined) return run.usernsOffset;
  const fs = yield* FileSystem.FileSystem;
  const subuid = yield* fs
    .readFileString(run.at("/etc/subuid"))
    .pipe(Effect.orElseSucceed(() => ""));
  const found = subuid
    .split("\n")
    .map((line) => line.split(":"))
    .find(([user]) => user === "dockremap")?.[1];
  if (found === undefined || found === "") {
    yield* warn(
      `Docker runs with userns-remap: set ALLOCO_USERNS_OFFSET in ${run.layout.launchFile}`,
    );
    return undefined;
  }
  // Validate now because Storage would otherwise reject the offset at boot after replacing the node container.
  if (!InstallSettings.isUsernsOffset(found)) {
    yield* require(run, `/etc/subuid starts dockremap at ${found}, not a subordinate id whose range fits 32 bits: fix it or give --userns-offset`);
    return undefined;
  }
  return found;
});

const subordinateIdsOf = Effect.fn("Installer.subordinateIdsOf")(function* (run: Run) {
  const fs = yield* FileSystem.FileSystem;
  const exists = (path: string) => fs.exists(run.at(path)).pipe(Effect.orElseSucceed(() => false));
  return { uid: yield* exists("/etc/subuid"), gid: yield* exists("/etc/subgid") };
});

/** Refuses to proceed while an update is in progress or `update.json` is unreadable. */
const checkNoUpdate = Effect.fn("Installer.checkNoUpdate")(function* (run: Run, dataDir: string) {
  const file = `${dataDir}/update.json`;
  const found = yield* UpdateRecord.read(run.at(dataDir)).pipe(
    Effect.catchTags({
      UpdateRecordUnreadable: () =>
        refuse(`Cannot read the update record ${file}. Repair or remove it first.`),
    }),
  );
  if (Option.isNone(found)) return;
  const { stage } = found.value;
  if (!UpdateRecord.isFinal(stage)) {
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

/**
 * Resolves `ref` locally or pulls it; the installer container holds no registry credentials, so
 * private images must be pulled on the host first.
 */
const localImage = Effect.fn("Installer.localImage")(function* (run: Run, ref: string) {
  const containers = yield* SelfContainers;
  const local = yield* containers.inspectImage(ref);
  if (Option.isSome(local)) return local.value;
  const quoted = InstallSettings.shellQuote(ref);
  yield* step(run, `docker pull ${quoted}`, containers.pullImage(ref)).pipe(
    Effect.catch((error) =>
      refuse(
        `cannot pull ${ref}: ${error.message}; a private image must be pulled on the host first (docker pull ${quoted}), then run install.sh again`,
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

const existingNode = Effect.fn("Installer.existingNode")(function* (run: Run) {
  if (run.dryRun) return Option.none<SelfContainer>();
  const containers = yield* SelfContainers;
  const found = yield* containers.inspect(run.name);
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

const decodeLaunch = Schema.decodeUnknownOption(UpdateRecord.LaunchSettingsJson);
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

interface CurrentLaunch {
  readonly content: Uint8Array;
  readonly text: string;
  readonly settings: Option.Option<UpdateRecord.LaunchSettings>;
}

const currentLaunch = Effect.fn("Installer.currentLaunch")(function* (run: Run) {
  const host = yield* Host;
  const found = yield* host.readFile(run.at(run.layout.dataDir), "launch.json", {
    maxBytes: MAX_LAUNCH_BYTES,
  });
  return Option.map(found, ({ content }): CurrentLaunch => {
    const text = new TextDecoder().decode(content);
    return { content, text, settings: decodeLaunch(text) };
  });
});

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
    run.reconfigure && Option.isSome(node) && node.value.imageId !== (yield* imageIdOf(pinned)).id;
  if (!keepsOther) {
    return {
      gateway: run.gatewayImage ?? imageOf(run.manifest?.images.gateway),
      builder: run.builderImage ?? imageOf(run.manifest?.images.builder),
    };
  }
  if (run.gatewayImage === undefined || run.builderImage === undefined) {
    yield* say(
      `container ${run.name} runs another release than ${pinned}: keeping its gateway and builder images where no flag names them`,
    );
  }
  return {
    gateway: run.gatewayImage ?? env?.["ALLOCO_GATEWAY_IMAGE"],
    builder: run.builderImage ?? env?.["ALLOCO_BUILDER_IMAGE"],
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
  const dir = run.at(run.layout.dataDir);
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

/** Preserves an existing directory's mode because `--root` or `--log-dir` may be shared, such as `/srv`. */
const makeShared = Effect.fn("Installer.makeShared")(function* (
  run: Run,
  dir: string,
  mode: FileMode.FileMode,
) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* Host;
  if (!(yield* fs.exists(run.at(dir)))) {
    if (run.hostPrefix !== "" && !run.dryRun) {
      return yield* refuse(
        `${dir} is not mounted at ${run.at(dir)}. Run alloco install through install.sh.`,
      );
    }
    yield* step(
      run,
      `mkdir -p -m ${FileMode.toOctal(mode)} ${InstallSettings.shellQuote(dir)}`,
      Effect.andThen(
        fs.makeDirectory(run.at(dir), { recursive: true }),
        host.ensureVolumeDir(run.at(dir), { ...run.owner, mode }),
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
      host.ensureVolumeDir(run.at(dir), { ...run.owner, mode }),
    ),
  );

const dataDirOf = (node: Option.Option<SelfContainer>) =>
  Option.flatMapNullishOr(
    node,
    (found) =>
      found.mounts.find((mount) => mount.target === "/data")?.source ??
      found.binds
        .map((bind) => bind.split(":"))
        .find(([, target]) => target === "/data")
        ?.at(0),
  );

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
  if (!(yield* fs.exists(run.at(current.value)))) {
    // On the host (empty hostPrefix), a missing previous data directory means no update can lock or run against it.
    if (run.hostPrefix === "") return [run.layout.dataDir];
    return yield* refuse(
      `Cannot lock updates for ${run.name}. Its data directory ${current.value} is not mounted. Use the existing --root, or wait for updates to finish and remove the container with docker rm --force ${run.name}.`,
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
    yield* holdUpdaterLock(run.at(dataDir)).pipe(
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
  for (const dir of dataDirs) yield* checkNoUpdate(run, dir);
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

const shownRun = (spec: Omit<SelfSpec, "image">, image: string) =>
  [
    "docker run --detach",
    `--name ${spec.name} --restart always --network ${spec.networkMode}`,
    ...(spec.usernsMode === undefined ? [] : [`--userns ${spec.usernsMode}`]),
    ...(spec.capAdd ?? []).map((cap) => `--cap-add ${cap}`),
    ...(spec.mounts ?? []).map(
      (mount) =>
        `--mount ${InstallSettings.shellQuote(`type=bind,source=${mount.source},target=${mount.target}${mount.readOnly ? ",readonly" : ""}`)}`,
    ),
    ...spec.binds.map((bind) => `--volume ${InstallSettings.shellQuote(bind)}`),
    ...Object.entries(spec.env).map(
      ([key, value]) => `--env ${InstallSettings.shellQuote(`${key}=${value}`)}`,
    ),
    InstallSettings.shellQuote(image),
  ].join(" ");

interface Placed {
  readonly id: ContainerId;
  readonly restarts: number;
}

const runNode = Effect.fn("Installer.runNode")(function* (
  run: Run,
  launch: UpdateRecord.LaunchSettings,
  image: Image,
  id: Effect.Effect<ImageId, InstallRefused | Schema.SchemaError | EngineFailure, SelfContainers>,
) {
  const containers = yield* SelfContainers;
  if (run.dryRun) {
    yield* say(
      `+ ${shownRun(nodeSpec(launch, { id: image.ref, digest: image.digest }), image.ref)}`,
    );
    return undefined;
  }
  const spec = nodeSpec(launch, { id: yield* id, digest: image.digest });
  yield* say(`+ ${shownRun(spec, image.ref)}`);
  const created = yield* containers.create(spec);
  yield* containers.start(created);
  const placed: Placed = { id: created, restarts: 0 };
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
    yield* step(run, `docker rm --force ${run.name}`, containers.remove(found.id));
    return yield* runNode(
      run,
      launch,
      { ref: kept, digest: found.env["ALLOCO_IMAGE_DIGEST"] },
      Effect.succeed(keptId),
    );
  }
  if (!found.running) {
    yield* step(run, `docker start ${run.name}`, containers.start(found.id));
    // Docker resets the restart counter on a manual start.
    return run.dryRun ? undefined : { id: found.id, restarts: 0 };
  }
  const placed: Placed | undefined = run.dryRun
    ? undefined
    : { id: found.id, restarts: found.restartCount };
  yield* say(`container ${run.name}: already running`);
  const pinnedId = (yield* imageIdOf(pinned)).id;
  if (found.imageId !== pinnedId) {
    yield* warn(
      `container ${run.name} runs another image: change versions with \`alloco update run\``,
    );
  }
  return placed;
});

/** Verifies the placed container is still running without restarting so readiness probes cannot match another process on the port. */
const checkPlaced = Effect.fn("Installer.checkPlaced")(function* (run: Run, placed: Placed) {
  const containers = yield* SelfContainers;
  const found = yield* containers.inspect(placed.id);
  const logs = `see \`docker logs ${run.name}\``;
  if (Option.isNone(found) || found.value.name !== run.name) {
    return yield* refuse(`container ${run.name} (${placed.id}) is gone: ${logs}`);
  }
  if (found.value.restarting || found.value.restartCount > placed.restarts) {
    return yield* refuse(`container ${run.name} restarted: ${logs}`);
  }
  if (!found.value.running) return yield* refuse(`container ${run.name} exited: ${logs}`);
});

const bootstrapCodeOf = Effect.fn("Installer.bootstrapCodeOf")(function* (run: Run) {
  const host = yield* Host;
  const found = yield* host
    .readFile(run.at(run.layout.dataDir), "bootstrap.code", { maxBytes: MAX_BOOTSTRAP_BYTES })
    .pipe(Effect.orElseSucceed(() => Option.none()));
  return Option.filter(
    Option.map(found, ({ content }) => new TextDecoder().decode(content).trim()),
    (code) => code !== "",
  );
});

const awaitReady = Effect.fn("Installer.awaitReady")(function* (run: Run, placed: Placed) {
  const within = run.healthDeadline ?? DEFAULT_HEALTH_DEADLINE;
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(within);
  let seen = "it never answered";
  yield* say("waiting for the node to answer ready");
  // oxlint-disable-next-line alloco/no-span-around-loop -- ends at its deadline, a few minutes at most.
  for (;;) {
    yield* checkPlaced(run, placed);
    const left = deadline - (yield* Clock.currentTimeMillis);
    if (left <= 0) break;
    const answer = yield* probeReady(`http://127.0.0.1:${run.port}`, Duration.millis(left));
    if (Option.isSome(answer) && answer.value.ready) return yield* checkPlaced(run, placed);
    if (Option.isSome(answer)) seen = lacking(answer.value);
    yield* Effect.sleep(run.pollEvery ?? DEFAULT_POLL);
  }
  return yield* refuse(
    `The node is not ready after ${Duration.format(within)} (${seen}). Check \`docker logs ${run.name}\`.`,
  );
});

export const install = Effect.fn("Installer.install")(function* (options: InstallOptions) {
  const run: Run = {
    ...options,
    layout: InstallSettings.layoutOf(options.root, options.logDir),
    at: (path) => `${options.hostPrefix}${path}`,
  };
  if (run.dryRun) yield* say("dry run: every step is only shown");
  const info = yield* checkHost(run);
  const usernsOffset = yield* usernsOffsetOf(run, info?.securityOptions ?? []);
  const subordinateIds = yield* subordinateIdsOf(run);
  const found = yield* existingNode(run);
  const dataDirs = yield* dataDirsOf(run, found);
  yield* lockUpdates(run, dataDirs);
  const node = yield* lockedNode(run, dataDirs);
  yield* checkPort(run, node);

  yield* say("resolving images");
  const pinned = yield* pin(run, run.image);
  const current = yield* currentLaunch(run);
  const currentEnv = Option.getOrUndefined(Option.flatMap(current, (found) => found.settings))?.env;
  const release = yield* releaseImages(run, node, pinned, currentEnv);
  const builderImage = release.builder === undefined ? undefined : yield* pin(run, release.builder);
  const gatewayImage = release.gateway === undefined ? undefined : yield* pin(run, release.gateway);
  yield* checkVersion(run, pinned);

  const launch = InstallSettings.launchSettingsOf(
    { ...run, builderImage, gatewayImage, usernsOffset, subordinateIds },
    currentEnv,
  );
  if (InstallSettings.holdsControl(launch)) return yield* refuse("control character in a setting");
  const text = yield* encodeLaunch(launch);
  const plan = yield* planLaunch(run, launch, current);

  yield* makeDirectories(run);
  if (plan.write) yield* writeLaunch(run, text, plan.previous);
  const placed = yield* placeNode(run, launch, node, pinned);
  if (placed === undefined) return text;
  yield* awaitReady(run, placed);
  // A node already there keeps its image, which an update may have moved past --image.
  const image = Option.match(node, {
    onNone: () => pinned,
    onSome: (found) => found.env["ALLOCO_IMAGE"] ?? found.image,
  });
  const bootstrapCode = yield* bootstrapCodeOf(run);
  for (const line of InstallSettings.closingWords(
    run,
    run.dockerSocket,
    image,
    Option.getOrUndefined(bootstrapCode),
  )) {
    yield* say(line);
  }
  return text;
}, Effect.scoped);
