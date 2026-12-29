/**
 * Installs or reconfigures an alloco node on a containerd host (`alloco install`). Dry runs only
 * read: they acquire no locks and change nothing on the host.
 */
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";

import { FileMode } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { ImageId, type SelfContainer } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import type { HostGid, HostUid } from "@alloco/runtime/host/Ownership.ts";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as GatewayPorts from "#domains/GatewayPorts.ts";
import * as OfflineStore from "#store/OfflineStore.ts";
import { DATABASE, PRIVATE_DIRECTORY } from "#store/Preflight.ts";

import * as HostBinary from "./HostBinary.ts";
import * as InstallSettings from "./InstallSettings.ts";
import * as Launch from "./Launch.ts";
import type { Manifest } from "./Releases.ts";
import { OfflineFailed } from "./SystemErrors.ts";
import {
  awaitReady,
  DEFAULT_SETTLE_SECONDS,
  holdUpdaterLock,
  refuseUnfinished,
  removeContainer,
  VERSION_LABEL,
} from "./UpdateParts.ts";

export interface InstallOptions extends InstallSettings.Values {
  readonly image: string;
  /** Names the images that no flag does; its version must be the one `image` is labelled with. */
  readonly manifest: Manifest | undefined;
  readonly builderImage: string | undefined;
  readonly gatewayImage: string | undefined;
  readonly reconfigure: boolean;
  readonly dryRun: boolean;
  readonly containerdSocket: string;
  readonly owner: { readonly uid: HostUid; readonly gid: HostGid };
  readonly pollEvery?: Duration.Duration | undefined;
}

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
const TITLE_LABEL = "org.opencontainers.image.title";
const DEADLINE_SECONDS = 90;

interface Run extends InstallOptions {
  readonly port: number;
  readonly pollEvery: Duration.Duration;
  readonly layout: InstallSettings.Layout;
}

const refuse = (detail: string) => Effect.fail(OfflineFailed.make({ detail }));
const say = (line: string) => Console.error(line);
const warn = (line: string) => Console.error(`warning: ${line}`);
const require = (run: Run, problem: string) => (run.dryRun ? warn(problem) : refuse(problem));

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

const encodePretty = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));
const decodeImageId = Schema.decodeEffect(ImageId);

/** The image `ref` names, pulled when it is not here. The installer has no registry credentials. */
const imageOf = Effect.fn("Installer.imageOf")(function* (ref: string) {
  const containers = yield* SelfContainers;
  const here = yield* containers.inspectImage(ref);
  if (Option.isSome(here)) return here.value;
  const quoted = InstallSettings.shellQuote(ref);
  yield* say(`+ pull ${quoted}`);
  yield* containers
    .pullImage(ref)
    .pipe(
      Effect.catch((error) =>
        refuse(
          `Cannot pull ${ref}: ${error.message}. Pull a private image on the host first (ctr -n alloco images pull --user USER ${quoted}), then run install.sh again.`,
        ),
      ),
    );
  const pulled = yield* containers.inspectImage(ref);
  return Option.isSome(pulled)
    ? pulled.value
    : yield* refuse(`image ${ref} is not here after its pull`);
});

/** `ref` by its digest, or by its ID when the engine knows no digest of it. */
const pin = Effect.fn("Installer.pin")(function* (ref: string) {
  const { id, repoDigests } = yield* imageOf(ref);
  if (ref.includes("@sha256:")) return ref;
  const repository = ref.replace(/:[^/:]+$/u, "");
  return repoDigests.find((digest) => digest.startsWith(`${repository}@sha256:`)) ?? id;
});

/** The node called `name`, unless that container is another program or another installation. */
const nodeAt = Effect.fn("Installer.nodeAt")(function* (run: Run, name: string) {
  const containers = yield* SelfContainers;
  const found = yield* containers.inspect(name);
  if (Option.isNone(found)) return undefined;
  const { labels, env } = found.value;
  // --reconfigure removes it and runs its image with SYS_ADMIN on the host network.
  if (labels[TITLE_LABEL] !== "alloco") {
    return yield* refuse(
      `Container ${name} is not an alloco node (image title: ${labels[TITLE_LABEL] || "none"}). Choose another --name or remove that container.`,
    );
  }
  if (env["ALLOCO_DATA_DIR"] !== run.layout.dataDir) {
    return yield* refuse(
      `Container ${name} is the node of ${env["ALLOCO_DATA_DIR"] ?? "another installation"}, not of ${run.layout.dataDir}. Choose another --name, or pass that node's --root.`,
    );
  }
  return found.value;
});

/** The name of a node's replacement until the node is gone. */
const nextName = ({ name }: Run) => `${name}-next`;

/** The node, or the replacement that a `--reconfigure` left when it broke off in between. */
const existingNode = Effect.fn("Installer.existingNode")(function* (run: Run) {
  const node = yield* nodeAt(run, run.name);
  if (node !== undefined) return node;
  const next = yield* nodeAt(run, nextName(run));
  if (next !== undefined && !run.dryRun) {
    yield* (yield* SelfContainers).rename(next.id, run.name);
  }
  return next;
});

const portHeld = (port: number) =>
  Effect.callback<boolean>((resume) => {
    const server = NodeNet.createServer();
    server.once("error", (error: NodeJS.ErrnoException) =>
      resume(Effect.succeed(error.code === "EADDRINUSE")),
    );
    server.listen(port, "127.0.0.1", () => server.close(() => resume(Effect.succeed(false))));
  });

const checkPort = Effect.fn("Installer.checkPort")(function* (
  run: Run,
  node: SelfContainer | undefined,
) {
  const isItsOwn = node?.running === true && node.env["ALLOCO_PORT"] === String(run.port);
  if (!isItsOwn && (yield* portHeld(run.port))) {
    yield* require(run, `127.0.0.1:${run.port} is already in use: pick another --port`);
  }
});

/** Refuses gateway ports that a server publishes: the new node would not start. */
const checkGatewayPorts = Effect.fn("Installer.checkGatewayPorts")(function* (
  dataDir: string,
  ports: GatewayPorts.GatewayPorts,
) {
  const fs = yield* FileSystem.FileSystem;
  const database = `${dataDir}/${DATABASE}`;
  if (!(yield* fs.exists(database))) return;
  const claimed = yield* OfflineStore.read(database, GatewayPorts.claimOn(ports)).pipe(
    Effect.catchTags({
      StoreError: ({ message }) =>
        Effect.as(
          warn(`cannot read which ports the servers publish, the node checks them: ${message}`),
          Option.none(),
        ),
    }),
  );
  if (Option.isSome(claimed)) {
    return yield* refuse(`--http-port and --https-port: ${claimed.value.message}`);
  }
});

const differences = (current: string, wanted: string) => {
  const before = current.split("\n");
  const after = wanted.split("\n");
  return [
    ...before.filter((line) => !after.includes(line)).map((line) => `- ${line}`),
    ...after.filter((line) => !before.includes(line)).map((line) => `+ ${line}`),
  ];
};

/** Says what changes in `launch.json`, which only `--reconfigure` may. */
const checkLaunch = Effect.fn("Installer.checkLaunch")(function* (
  run: Run,
  current: string,
  settings: Launch.Settings | undefined,
  wanted: Launch.Settings,
) {
  if (NodeUtil.isDeepStrictEqual(settings, wanted)) return;
  const shown = settings === undefined ? current : yield* encodePretty(settings);
  const desired = yield* encodePretty(wanted);
  for (const line of differences(shown, desired)) yield* say(line);
  if (run.reconfigure) return;
  yield* require(run, `${run.layout.launchFile} holds other settings: run again with --reconfigure to replace them`);
});

const makeRoot = Effect.fn("Installer.makeRoot")(function* ({ root, owner }: Run) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* Host;
  // One that is there keeps its mode, as others may share it, such as /srv.
  if (yield* fs.exists(root)) return;
  yield* fs.makeDirectory(root, { recursive: true });
  yield* host.ensureVolumeDir(root, { ...owner, mode: ROOT_DIRECTORY });
});

const makeDirectories = Effect.fn("Installer.makeDirectories")(function* (
  { owner }: Run,
  directories: ReturnType<typeof InstallSettings.ownDirectories>,
) {
  const host = yield* Host;
  for (const { path, readable } of directories) {
    const mode = readable ? READABLE_DIRECTORY : PRIVATE_DIRECTORY;
    yield* host.ensureVolumeDir(path, { ...owner, mode });
  }
});

/** Starts the node, made anew unless one that runs with these settings is there. */
const placeNode = Effect.fn("Installer.placeNode")(function* (
  run: Run,
  launch: Launch.Settings,
  image: Launch.NodeImage,
  node: SelfContainer | undefined,
) {
  const containers = yield* SelfContainers;
  if (node === undefined || run.reconfigure) {
    const timing = { pollEvery: run.pollEvery, stopTimeoutSeconds: 30 };
    const spec = Launch.nodeSpec(launch, image);
    let id;
    if (node === undefined) {
      yield* say(`+ create and start container ${run.name}`);
      id = yield* containers.create(spec);
    } else {
      // Without the node, nothing would say which release was installed.
      yield* say(`+ replace container ${run.name}`);
      const left = yield* nodeAt(run, nextName(run));
      if (left !== undefined) yield* removeContainer(left.id, timing);
      id = yield* containers.create({ ...spec, name: nextName(run) });
      yield* removeContainer(node.id, timing);
      yield* containers.rename(id, run.name);
    }
    yield* containers.start(id);
    return { id, isNew: true };
  }
  if (!node.watched || node.restartPolicy !== "always") {
    yield* say(`+ restart container ${run.name} after a crash or a reboot`);
    yield* containers.setRestartPolicy(node.id, "always");
  }
  if (node.running) yield* say(`container ${run.name}: already running`);
  else {
    yield* say(`+ start container ${run.name}`);
    yield* containers.start(node.id);
  }
  return { id: node.id, isNew: false };
});

export const install = Effect.fn("Installer.install")(function* (options: InstallOptions) {
  const fs = yield* FileSystem.FileSystem;
  const layout = InstallSettings.layoutOf(options.root);
  const { dataDir, launchFile } = layout;
  const current = yield* Launch.readText(dataDir);
  const decoded = yield* Effect.option(Effect.flatMap(Effect.fromOption(current), Launch.decode));
  const settings = Option.getOrUndefined(decoded);
  const saved = settings?.env;
  const run: Run = {
    ...options,
    layout: InstallSettings.keptLogs(layout, saved),
    port: options.port ?? Number(saved?.["ALLOCO_PORT"] ?? InstallSettings.DEFAULT_PORT),
    pollEvery: options.pollEvery ?? Duration.seconds(2),
  };
  const storageDir = yield* checkHost(run);
  if (!run.dryRun) {
    yield* makeRoot(run);
    yield* makeDirectories(run, [{ path: dataDir, readable: false }]);
    yield* holdUpdaterLock(dataDir);
  }
  yield* refuseUnfinished(dataDir);
  const node = yield* existingNode(run);
  yield* checkPort(run, node);

  // A node that is there keeps its release: only an update changes it.
  const kept = node === undefined ? undefined : (saved ?? node.env);
  const gateway =
    run.gatewayImage ?? (kept?.["ALLOCO_GATEWAY_IMAGE"] || run.manifest?.images.gateway);
  const builder =
    run.builderImage ?? (kept?.["ALLOCO_BUILDER_IMAGE"] || run.manifest?.images.builder);
  const pinned = (ref: string | null | undefined) =>
    ref === null || ref === undefined || run.dryRun ? Effect.succeed(ref ?? undefined) : pin(ref);
  const gatewayImage = yield* pinned(gateway);
  const builderImage = yield* pinned(builder);
  const launch = InstallSettings.launchSettingsOf(
    { ...run, builderImage, gatewayImage, storageDir },
    saved,
  );
  if (InstallSettings.holdsControl(launch)) return yield* refuse("control character in a setting");
  const ports = InstallSettings.launchPorts(launch);
  if (Result.isFailure(ports)) return yield* refuse(ports.failure);
  yield* checkGatewayPorts(dataDir, ports.success);
  if (Option.isSome(current)) yield* checkLaunch(run, current.value, settings, launch);
  const text = yield* Launch.encode(launch);
  if (run.dryRun) {
    yield* say(`dry run: ${run.image} would run as container ${run.name}`);
    return text;
  }

  const ref = node === undefined ? yield* pin(run.image) : node.image;
  const image =
    node === undefined
      ? yield* imageOf(ref)
      : { id: yield* decodeImageId(node.imageId), labels: node.labels };
  const version = image.labels[VERSION_LABEL];
  if (node === undefined && run.manifest !== undefined && version !== run.manifest.version) {
    return yield* refuse(
      `${run.image} is version ${version ?? "unlabelled"}, not ${run.manifest.version} as its manifest says`,
    );
  }
  if (node !== undefined) {
    yield* say(`container ${run.name} keeps its release: only \`alloco update node\` changes it`);
  }
  yield* makeDirectories(run, InstallSettings.ownDirectories(run.layout));
  yield* say(`+ write ${launchFile}`);
  yield* Launch.write(dataDir, launch);
  // Before the node starts, so its commands are there when it does not.
  yield* HostBinary.place(layout.binDir, image.id);
  const digest =
    node === undefined ? /@(sha256:.+)$/u.exec(ref)?.[1] : node.env["ALLOCO_IMAGE_DIGEST"];
  const placed = yield* placeNode(run, launch, { id: image.id, digest }, node);

  yield* say("waiting for the node to answer ready");
  const problem = yield* awaitReady(
    {
      base: Launch.baseUrlOf(launch),
      name: run.name,
      pollEvery: run.pollEvery,
      deadlineSeconds: DEADLINE_SECONDS,
      settleSeconds: DEFAULT_SETTLE_SECONDS,
      mayRestart: !placed.isNew,
    },
    ({ readyId }) =>
      readyId === undefined || readyId === Crypto.sha256Hex(placed.id)
        ? undefined
        : `another node answered on port ${run.port}`,
  );
  if (problem !== undefined) {
    return yield* refuse(
      `The node is not ready: ${problem}. Read its log: \`${layout.binary} node logs ${run.name}\``,
    );
  }
  const code = yield* Effect.option(fs.readFileString(`${dataDir}/bootstrap.code`));
  for (const line of InstallSettings.closingWords(run, Option.getOrUndefined(code)?.trim())) {
    yield* say(line);
  }
  return text;
}, Effect.scoped);
