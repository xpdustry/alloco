// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.layer takes Node's own createServer.
import * as NodeHttp from "node:http";

import { type Catalog, type Ids, Ownership, SESSION_COOKIE } from "@alloco/contract";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";

import { Authenticator } from "#access/Authenticator.ts";
import { Organisations } from "#access/Organisations.ts";
import type * as PrincipalLoader from "#access/PrincipalLoader.ts";
// A fake node's passwords guard nothing, and its tests sign in often.
import { CHEAP_PASSWORD_HASH } from "#access/TestAccess.ts";
import * as Router from "#api/Router.ts";
import * as WebSocketTransport from "#api/WebSocketTransport.ts";
import * as FakeBuildKit from "#builds/FakeBuildKit.ts";
import * as DnsCheck from "#catalog/DnsCheck.ts";
import * as GatewayLayer from "#catalog/GatewayLayer.ts";
import * as NodeIdentity from "#catalog/NodeIdentity.ts";
import { Projects } from "#catalog/Projects.ts";
import { Recipes } from "#catalog/Recipes.ts";
import * as FakeDiscord from "#discord/FakeDiscord.ts";
import { Engine } from "#engine/Engine.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import { Label } from "#engine/Labels.ts";
import type { ContainerStats } from "#engine/Objects.ts";
import type { Resolved } from "#engine/Policy.ts";
import { archive, entry } from "#engine/TestTar.ts";
import * as EventBus from "#events/EventBus.ts";
import * as FakeCaddy from "#gateway/FakeCaddy.ts";
import * as FakeCloudflareDns from "#gateway/FakeCloudflareDns.ts";
import * as TestCloudflare from "#gateway/TestCloudflare.ts";
import * as FakeHost from "#host/FakeHost.ts";
import * as LogFile from "#host/LogFile.ts";
import { hostGid, hostUid } from "#host/Ownership.ts";
import { BackupPolicies } from "#lifecycle/BackupPolicies.ts";
import { Backups } from "#lifecycle/Backups.ts";
import { EngineWatcher } from "#lifecycle/EngineWatcher.ts";
import * as FakeHelpers from "#lifecycle/FakeHelpers.ts";
import { UnitChanges } from "#lifecycle/UnitChanges.ts";
import * as UnitProbes from "#lifecycle/UnitProbes.ts";
import * as Logger from "#observability/Logger.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as Parser from "#recipe-format/Parser.ts";
import * as VolumeProvisioner from "#storage/VolumeProvisioner.ts";
import { fetchVolume } from "#storage/VolumeRows.ts";
import { Volumes } from "#storage/Volumes.ts";
import * as Commit from "#store/Commit.ts";
import * as CommitHooks from "#store/CommitHooks.ts";
import * as Failpoints from "#store/Failpoints.ts";
import * as KeyRing from "#store/KeyRing.ts";
import * as ReadDb from "#store/ReadDb.ts";
import * as Secrets from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";
import * as WriteDb from "#store/WriteDb.ts";
import * as NodeSettings from "#system/NodeSettings.ts";
import * as AllocoWorker from "#worker/AllocoWorker.ts";
import { JOBS } from "#worker/contained/Jobs.ts";
import * as TestWorker from "#worker/TestWorker.ts";

import * as Assembly from "./Assembly.ts";
import * as BuiltinRecipes from "./BuiltinRecipes.ts";
import * as FakeShowcase from "./FakeShowcase.ts";
import * as FakeUpdates from "./FakeUpdates.ts";

const FAKE_ADMIN = { username: "admin", password: "alloco-fake-admin" } as const;

const WORKER = "alloco/alloco:fake";
const GAME_IMAGE = "registry.example/paper@sha256:fake";
const APP_IMAGE = "registry.example/web:1";
const MiB = 1024 * 1024;
/** RFC 5737 and RFC 3849 documentation addresses so ports format as full addresses without routing anywhere. */
const NODE = { name: "fake-node", addresses: ["203.0.113.7", "2001:db8::7"] };

const RECIPE = `
slug: paper
name: Paper
runtime:
  image: ${GAME_IMAGE}
  user: { uid: 1000, gid: 1000 }
  cmd: ["java", "-jar", "paper.jar"]
  workingDir: /data
  console: true
volumes:
  - name: world
    target: /data
install:
  - name: Download
    shell: { script: "echo downloading paper" }
update:
  - name: Upgrade
    shell: { script: "echo upgrading paper" }
`;

export interface Options {
  readonly port: number;
  readonly dataDir: string;
  readonly panelDir: string;
  readonly origins?: ReadonlyArray<URL> | undefined;
  /** How long a `*.slow.*` archive job and a release update take; 4 seconds unless given. */
  readonly slow?: Duration.Duration | undefined;
  /** What a `*.slow.*` archive job waits for, in place of `slow`. */
  readonly archives?: Effect.Effect<void> | undefined;
  /** When true (`pnpm dev`), mints a fake-admin session on unauthenticated `GET /v1/me` requests. */
  readonly autoLogin?: boolean | undefined;
  /**
   * `showcase` seeds an organisation shaped like xpdustry's in place of the small default one;
   * `none` keeps what `dataDir` holds, as a node does when it restarts.
   */
  readonly seed?: "default" | "showcase" | "none" | undefined;
}

const PASSWD = `root:x:0:0:root:/root:/bin/bash
daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin
nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin
app:x:1000:1000::/home/app:/bin/sh
`;
const IMAGE_USERS: Readonly<Record<string, string>> = {
  "/etc/passwd": PASSWD,
  "/etc/group": "root:x:0:\napp:x:1000:\n",
};

const WORLD_ARCHIVE = archive(
  entry({ name: "./", type: "directory" }),
  entry({ name: "./level.dat", content: "a fake world" }),
);

const ARCHIVE_JOBS = new Set(["extract", "compress"]);

const decodeRename = Schema.decodeUnknownOption(Schema.fromJsonString(JOBS.rename));
const decodeRemove = Schema.decodeUnknownOption(Schema.fromJsonString(JOBS.remove));

const decodeCompress = Schema.decodeUnknownOption(Schema.fromJsonString(JOBS.compress));

const REFUSALS = {
  missing: { missing: true, detail: "the entry or its destination does not exist" },
  exists: { exists: true, detail: "the destination already exists" },
  inside: { detail: "a directory cannot move into itself" },
} as const;

/** Renames and removals change the fake host's files, so the panel shows what a real node would. */
const changedFiles = Effect.fn("FakeNode.changedFiles")(function* (resolved: Resolved) {
  const [job = "", input = ""] = resolved.process.cmd ?? [];
  const rename = job === "rename" ? decodeRename(input) : Option.none();
  const remove = job === "remove" ? decodeRemove(input) : Option.none();
  const mount = Arr.findFirst(resolved.mounts, (each) => each.kind === "volume");
  if (Option.isNone(mount) || (Option.isNone(rename) && Option.isNone(remove))) {
    return Option.none();
  }
  const engine = yield* Engine;
  const host = yield* FakeHost.FakeHostControl;
  const { mountpoint } = yield* engine.inspectVolume(mount.value.source);
  const outcome = Option.isSome(rename)
    ? yield* host.moveTree(`${mountpoint}/${rename.value.from}`, `${mountpoint}/${rename.value.to}`)
    : Option.isSome(remove) && (yield* host.removeTree(`${mountpoint}/${remove.value.path}`))
      ? "moved"
      : "missing";
  return Option.some(
    outcome === "moved"
      ? { exitCode: 0, logs: yield* TestWorker.resultLine({ status: "ok" }) }
      : {
          exitCode: AllocoWorker.EXIT_REFUSED,
          logs: yield* TestWorker.resultLine({ status: "refused", ...REFUSALS[outcome] }),
        },
  );
});

/** Puts a stand-in where a compress job would write its archive, so the panel lists one. */
const packed = Effect.fn("FakeNode.packed")(function* (resolved: Resolved) {
  const [job = "", input = ""] = resolved.process.cmd ?? [];
  const compress = job === "compress" ? decodeCompress(input) : Option.none();
  const mount = Arr.findFirst(resolved.mounts, (each) => each.kind === "volume");
  if (Option.isNone(compress) || Option.isNone(mount)) return;
  const engine = yield* Engine;
  const host = yield* FakeHost.FakeHostControl;
  const { mountpoint } = yield* engine.inspectVolume(mount.value.source);
  yield* host.addFile(`${mountpoint}/${compress.value.archive}`, WORLD_ARCHIVE);
});

const SLOW_STEPS = 100;

/** Takes `slow`, telling its progress as a compress worker does. */
const workingFor = (slow: Duration.Duration) => (say: TestWorker.Running["say"]) =>
  Effect.forEach(
    Arr.range(0, SLOW_STEPS - 1),
    (done) =>
      say(`${AllocoWorker.PROGRESS_PREFIX}{"done":${done},"total":${SLOW_STEPS}}\n`).pipe(
        Effect.andThen(Effect.sleep(Duration.times(slow, 1 / SLOW_STEPS))),
      ),
    { concurrency: 1, discard: true },
  );

const helpersOf = (slowly: ReturnType<typeof workingFor>, showcase: boolean) =>
  Effect.fn("FakeNode.helpers")(function* (resolved: Resolved, running: TestWorker.Running) {
    const command = Arr.join(resolved.process.cmd ?? [], " ");
    const changed = AllocoWorker.isWorker(resolved.process.entrypoint)
      ? yield* changedFiles(resolved)
      : Option.none();
    if (Option.isSome(changed)) return changed.value;
    const archiving =
      AllocoWorker.isWorker(resolved.process.entrypoint) &&
      ARCHIVE_JOBS.has(resolved.process.cmd?.[0] ?? "");
    // Archives named `*.slow.*` take a while and `*.broken.*` fail, so the panel shows both.
    const job = archiving ? (resolved.process.cmd?.[1] ?? "") : "";
    const archived = {
      exitCode: 0,
      logs: `ran: ${command}\n${AllocoWorker.RESULT_PREFIX}{"status":"ok"}\n`,
    };
    if (job.includes(".slow.")) {
      const stopped = yield* Effect.raceFirst(
        Effect.as(slowly(running.say), false),
        Effect.as(
          resolved.process.cmd?.[0] === "compress" ? running.stopAsked : Effect.never,
          true,
        ),
      );
      if (stopped) {
        return { exitCode: 1, logs: yield* TestWorker.resultLine({ status: "stopped" }) };
      }
    }
    if (job.includes(".broken.")) {
      return {
        exitCode: 2,
        logs: "gzip: stdin: unexpected end of file\ntar: Error is not recoverable\n",
      };
    }
    const done = Option.orElse(FakeHelpers.succeeded(resolved), () =>
      FakeHelpers.refusesReplacing(resolved),
    );
    if (Option.isSome(done)) return done.value;
    if (archiving) {
      yield* packed(resolved);
      return archived;
    }
    const out = Arr.findFirst(resolved.mounts, (mount) => mount.target === "/out");
    if (resolved.process.cmd?.[0] === "backup" && Option.isSome(out)) {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(out.value.source, { recursive: true });
      yield* fs.writeFile(`${out.value.source}/archive.tar.zst`, WORLD_ARCHIVE);
      // Showcase backups look the size real ones would: padded sparse, so they hold no memory.
      const bytes = showcase
        ? FakeShowcase.backupBytes(Arr.map(resolved.mounts, (mount) => mount.source))
        : undefined;
      if (bytes !== undefined) yield* fs.truncate(`${out.value.source}/archive.tar.zst`, bytes);
    }
    const exit = /\bexit ([1-9]\d*)\s*$/u.exec(command)?.[1];
    return { exitCode: exit === undefined ? 0 : Number(exit), logs: `ran: ${command}\n` };
  }, Effect.orDie);

/** Bridges `store/` commits to `EventBus` here because `store/` cannot import `events/`. */
const storeOf = (dataDir: string) => {
  const hooks = Layer.effect(
    CommitHooks.CommitHooks,
    Effect.map(EventBus.EventBus, (bus) => CommitHooks.CommitHooks.of({ onEvents: bus.publish })),
  );
  return Secrets.layer.pipe(
    Layer.provideMerge(KeyRing.layer({ path: `${dataDir}/master.key` })),
    Layer.provideMerge(Commit.layer),
    Layer.provideMerge(ReadDb.layer),
    Layer.provideMerge(WriteDb.layer({ filename: `${dataDir}/alloco.db` })),
    Layer.provide(Failpoints.layer),
    Layer.provide(hooks),
    Layer.provideMerge(EventBus.layer()),
  );
};

const slowOf = (options: Options) => options.slow ?? Duration.seconds(4);

const logDirOf = (options: Options) => `${options.dataDir}/${LogFile.DIRECTORY}`;

/** The gateway's, beside the node's own: the showcase writes a day of traffic into it. */
const accessLogOf = (options: Options) => `${options.dataDir}/gateway/access.log`;

/** What a `*.slow.*` archive job does: waits for what the options hold it with, or takes its time. */
const slowlyOf = ({ archives, ...options }: Options): ReturnType<typeof workingFor> =>
  archives === undefined ? workingFor(slowOf(options)) : () => archives;

const domainOf = (options: Options) =>
  Assembly.buildDomain(
    {
      volumesDir: `${options.dataDir}/volumes`,
      managedDir: `${options.dataDir}/managed`,
      cgroupRoot: "/sys/fs/cgroup",
      usernsRemapOffset: 0,
      backupsDir: `${options.dataDir}/backups`,
      consoleDir: `${options.dataDir}/console`,
      logDir: logDirOf(options),
      workerImage: WORKER,
      passwordHash: CHEAP_PASSWORD_HASH,
      update: { dataDir: options.dataDir },
    },
    {
      // The same host layer as below, so both see one set of files.
      engine: TestWorker.scripted(helpersOf(slowlyOf(options), options.seed === "showcase")).pipe(
        Layer.provide(FakeHost.layer),
      ),
      host: FakeHost.layer,
      gateway: GatewayLayer.layer({
        adminSocket: `${options.dataDir}/gateway.sock`,
        panelPort: options.port,
        cloudflareEvery: null,
        accessLog: accessLogOf(options),
      }).pipe(
        Layer.provideMerge(
          DnsCheck.layer({
            nodeAddresses: NODE.addresses,
            ...(options.seed === "showcase"
              ? { connect: FakeShowcase.resolver(NODE.addresses) }
              : {}),
          }),
        ),
        Layer.provideMerge(NodeIdentity.layer(NODE)),
        Layer.provideMerge(FakeCaddy.layer()),
        Layer.provideMerge(TestCloudflare.layer()),
      ),
      httpClient: NodeHttpClient.layerNodeHttp,
      cloudflareDns: FakeCloudflareDns.layer(),
      buildKit: FakeBuildKit.layer,
      selfContainers: FakeUpdates.selfContainers(options.dataDir, slowOf(options)),
      releases: FakeUpdates.releases,
      discord: FakeDiscord.client.pipe(Layer.provide(FakeDiscord.layer)),
      probe: UnitProbes.accepting,
    },
  );

const created = Effect.fn("FakeNode.created")(function* (
  principal: PrincipalLoader.Principal,
  projectId: Ids.ProjectId,
  input: Catalog.UnitCreate,
) {
  const change = yield* (yield* UnitChanges).create(principal, projectId, input);
  if (change.operationId === null) return;
  yield* (yield* OperationRunner).awaitOperation(change.operationId);
});

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const WORLD_FILES: ReadonlyArray<{
  readonly path: string;
  readonly ago: number;
  readonly content?: string;
}> = [
  { path: "eula.txt", ago: 12 * DAY, content: "eula=true\n" },
  { path: "server.properties", ago: 2 * HOUR, content: "motd=Welcome to the fake node\n" },
  { path: "world", ago: 5 * MINUTE },
  { path: "world/level.dat", ago: 5 * MINUTE, content: "a fake world" },
  { path: "logs", ago: 3 * MINUTE },
  {
    path: "logs/latest.log",
    ago: 3 * MINUTE,
    content: '[INFO] Done (3.2s)! For help, type "help"\n',
  },
];

const seedWorld = Effect.fn("FakeNode.seedWorld")(function* (volume: Ids.VolumeId) {
  const host = yield* FakeHost.FakeHostControl;
  const readDb = yield* ReadDb.ReadDb;
  const record = yield* readDb.read(fetchVolume(volume));
  if (record.allocation === null) return;
  const nowMs = yield* Clock.currentTimeMillis;
  const now = Math.floor(nowMs / 1000);
  const owner = { uid: hostUid(1000), gid: hostGid(1000) };
  for (const file of WORLD_FILES) {
    const path = `${record.allocation.directory}/${file.path}`;
    if (file.content === undefined) yield* host.addDirectory(path);
    else yield* host.addFile(path, new TextEncoder().encode(file.content), owner);
    yield* host.setModifiedAt(path, now - file.ago);
  }
});

const shippedImages = Effect.map(BuiltinRecipes.read(BuiltinRecipes.DEFAULT_DIR), (recipes) =>
  Arr.dedupe(
    Arr.flatMap(recipes, (recipe) =>
      Result.match(Parser.parse(recipe.yaml), {
        onFailure: () => [],
        onSuccess: (parsed) => [parsed.recipe.runtime.image],
      }),
    ),
  ),
);

const seed = Effect.fn("FakeNode.seed")(function* (
  travel: FakeShowcase.Travel | undefined,
  accessLog: string,
) {
  const showcase = travel !== undefined;
  const control = yield* FakeEngineControl;
  // The showcase seeds the shipped recipes: a server made from one pulls its image.
  const shipped = showcase ? yield* shippedImages : [];
  const images = [GAME_IMAGE, APP_IMAGE, ...(showcase ? [...FakeShowcase.IMAGES, ...shipped] : [])];
  yield* Effect.forEach(
    [WORKER, ...images],
    (image) => control.addImage(image, showcase ? FakeShowcase.imageOf(image) : undefined),
    { concurrency: 1, discard: true },
  );
  for (const image of images) {
    for (const [path, text] of Object.entries(IMAGE_USERS)) {
      yield* control.setImageFile(image, path, text);
    }
  }
  yield* Effect.flatMap(EngineWatcher, (watcher) => watcher.onEngineBack);

  const authenticator = yield* Authenticator;
  const code = yield* authenticator.createBootstrapToken;
  const { organisationId: org } = yield* authenticator.bootstrap({
    token: code,
    username: FAKE_ADMIN.username,
    password: Redacted.make(FAKE_ADMIN.password),
    organisationName: showcase ? FakeShowcase.ORGANISATION.name : "Fake Games",
    budget: showcase
      ? FakeShowcase.ORGANISATION.budget
      : { cpuMillis: 8000, memoryMiB: 16 * 1024, diskMiB: 64 * 1024 },
  });
  const session = yield* authenticator.login(
    FAKE_ADMIN.username,
    Redacted.make(FAKE_ADMIN.password),
  );
  const admin = session.principal;
  if (showcase) {
    yield* BuiltinRecipes.seed(BuiltinRecipes.DEFAULT_DIR);
    const signIn = Effect.map(
      authenticator.login(FAKE_ADMIN.username, Redacted.make(FAKE_ADMIN.password)),
      (fresh) => fresh.principal,
    );
    yield* FakeShowcase.seed(signIn, org, travel, accessLog);
    return { org };
  }

  const project = yield* (yield* Projects).create(admin, org, { name: "survival" });
  const volumes = yield* Volumes;
  const world = yield* volumes.create(admin, project.id, {
    name: "world",
    capBytes: 2048 * MiB,
    ownerUid: 1000,
    ownerGid: 1000,
  });
  const operationRunner = yield* OperationRunner;
  const preparing = yield* VolumeProvisioner.prepare(admin, world, {
    workerImage: WORKER,
  });
  yield* operationRunner.awaitOperation(preparing);
  yield* seedWorld(world.id);
  const policy = yield* (yield* BackupPolicies).create(admin, org, {
    name: "nightly",
    tiers: { daily: 7, weekly: 4 },
    destination: { kind: "local" },
  });
  const { value: seeded } = yield* volumes.get(admin, world.id);
  yield* volumes.setBackupPolicy(admin, world.id, {
    backupPolicyId: policy.id,
    revision: seeded.revision,
  });
  // The policy's first backup, taken now: its next one is a day away, so none starts mid-session.
  const firstBackup = yield* (yield* Backups).scheduled(world.id);
  yield* operationRunner.awaitOperation(firstBackup);

  const recipe = yield* (yield* Recipes).create(admin, {
    slug: "paper",
    name: "Paper",
    yaml: RECIPE,
  });
  yield* created(admin, project.id, {
    name: "paper",
    kind: "game",
    recipeRevisionId: recipe.latestRevision.id,
    mounts: [{ volumeId: world.id, target: "/data" }],
    ports: [{ containerPort: 25565, protocol: "tcp" }],
    variables: [{ key: "MOTD", kind: "value", value: "Welcome to the fake node" }],
    start: true,
  });
  yield* created(admin, project.id, {
    name: "map",
    kind: "app",
    process: {
      image: APP_IMAGE,
      user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
      cmd: ["serve", "--port", "8080"],
    },
    ports: [{ containerPort: 8080, protocol: "tcp", http: true }],
  });
  // A cutover under way: the server being replaced still holds 25565 outside alloco, so starting
  // the staged one is refused until it stops.
  yield* (yield* Organisations).addPortRange(admin, org, { fromPort: 25565, toPort: 25565 });
  const host = yield* FakeHost.FakeHostControl;
  yield* host.holdPort("tcp", 25565, true);
  yield* host.holdPort("udp", 25565, true);
  yield* created(admin, project.id, {
    name: "lobby",
    kind: "app",
    process: {
      image: APP_IMAGE,
      user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
      cmd: ["serve", "--port", "25565"],
    },
    ports: [
      { containerPort: 25565, protocol: "tcp", hostPort: 25565 },
      { containerPort: 25565, protocol: "udp", hostPort: 25565 },
    ],
  });
  return { org };
});

interface Load {
  cpu: number;
  stats: ContainerStats;
}

const wander = (value: number, step: number, low: number, high: number, roll: number) =>
  Math.min(high, Math.max(low, value + (roll - 0.5) * step));

/** Running servers on the fake node do a little work, so their usage charts have something to draw. */
const busywork = Effect.gen(function* () {
  const engine = yield* Engine;
  const control = yield* FakeEngineControl;
  const loads = new Map<string, Load>();
  const tick = Effect.gen(function* () {
    for (const container of yield* engine.listContainers()) {
      if (container.state !== "running" || container.labels[Label.unit] === undefined) continue;
      const load = loads.get(container.id) ?? {
        cpu: 0.2,
        stats: { networks: { rxBytes: 0, txBytes: 0 }, cpuUsageNanos: 0, memoryBytes: 0, pids: 4 },
      };
      const [cpu, ram, rx, tx, spike] = yield* Effect.all(
        Array.from({ length: 5 }, () => Random.next),
        { concurrency: 1 },
      );
      load.cpu = wander(load.cpu, 0.2, 0.02, 0.9, cpu ?? 0.5);
      // Stays under the container's own memory limit, as a well-sized server would.
      const { memoryBytes: limit } = yield* control.limitsOf(container.id);
      const ceiling = limit > 0 ? Math.min(700 * MiB, limit * 0.8) : 700 * MiB;
      const burst = (spike ?? 1) < 0.15 ? 40_000 : 0;
      load.stats = {
        networks: {
          rxBytes: load.stats.networks.rxBytes + Math.round((rx ?? 0) * 3_000 + burst / 4),
          txBytes: load.stats.networks.txBytes + Math.round((tx ?? 0) * 6_000 + burst),
        },
        cpuUsageNanos: load.stats.cpuUsageNanos + Math.round(load.cpu * 1e9),
        memoryBytes: Math.round(
          wander(load.stats.memoryBytes || 300 * MiB, 24 * MiB, 120 * MiB, ceiling, ram ?? 0.5),
        ),
        pids: load.stats.pids,
      };
      loads.set(container.id, load);
      yield* control.setStats(container.id, load.stats);
    }
  });
  yield* tick.pipe(Effect.ignore, Effect.repeat(Schedule.spaced("1 second")), Effect.forkScoped);
});

const announce = (options: Options, seeded: { readonly org: Ids.OrgId }) =>
  Effect.logInfo(
    [
      `alloco (fake) on http://127.0.0.1:${options.port}`,
      `sign in as ${FAKE_ADMIN.username} / ${FAKE_ADMIN.password}`,
      `organisation ${seeded.org}; data in ${options.dataDir} (deleted on exit)`,
    ].join("\n  "),
  );

const DEV_SIGNED_OUT_COOKIE = "alloco_dev_signed_out";
const DEV_COOKIE_OPTIONS = { path: "/", httpOnly: true, sameSite: "lax" } as const;

const isDoorwayReferer = (referer: string | undefined) => {
  if (referer === undefined) return false;
  try {
    const pathname = new URL(referer).pathname.replace(/\/+$/u, "");
    return pathname === "/bootstrap" || pathname === "/invite";
  } catch {
    return false;
  }
};

/**
 * Fake-node-only middleware for `pnpm dev`: signs the browser in as the fake admin on the first
 * unauthenticated `GET /v1/me`, preserves any valid session (including non-admin/invited users),
 * and tracks explicit sign-out per browser via a cookie.
 */
const devAutoLoginLayer = HttpRouter.middleware(
  Effect.gen(function* () {
    const authenticator = yield* Authenticator;
    return (httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const path = request.url.split("?", 1)[0] ?? "";
        if (request.method === "POST" && path === "/v1/auth/logout") {
          const response = yield* httpEffect;
          return response.status >= 200 && response.status < 300
            ? yield* Effect.orDie(
                HttpServerResponse.setCookie(
                  response,
                  DEV_SIGNED_OUT_COOKIE,
                  "1",
                  DEV_COOKIE_OPTIONS,
                ),
              )
            : response;
        }
        if (request.method === "POST" && path === "/v1/auth/login") {
          const response = yield* httpEffect;
          return response.status >= 200 && response.status < 300
            ? yield* Effect.orDie(
                HttpServerResponse.expireCookie(
                  response,
                  DEV_SIGNED_OUT_COOKIE,
                  DEV_COOKIE_OPTIONS,
                ),
              )
            : response;
        }
        if (
          request.method !== "GET" ||
          path !== "/v1/me" ||
          request.headers["authorization"] !== undefined ||
          request.cookies[DEV_SIGNED_OUT_COOKIE] === "1" ||
          isDoorwayReferer(request.headers["referer"])
        ) {
          return yield* httpEffect;
        }
        const existing = request.cookies[SESSION_COOKIE];
        if (existing !== undefined) {
          const valid = yield* authenticator.authenticateCookie(Redacted.make(existing)).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (valid) return yield* httpEffect;
        }
        const session = yield* authenticator
          .login(FAKE_ADMIN.username, Redacted.make(FAKE_ADMIN.password))
          .pipe(Effect.option);
        if (Option.isNone(session)) return yield* httpEffect;
        const secret = Redacted.value(session.value.secret);
        const response = yield* Effect.updateService(
          httpEffect,
          HttpServerRequest.HttpServerRequest,
          (current) =>
            current.modify({
              headers: Headers.set(current.headers, "cookie", `${SESSION_COOKIE}=${secret}`),
            }),
        );
        return response.status >= 200 && response.status < 300
          ? yield* Effect.orDie(
              HttpServerResponse.setCookie(response, SESSION_COOKIE, secret, {
                ...DEV_COOKIE_OPTIONS,
                expires: DateTime.toDateUtc(session.value.expiresAt),
              }),
            )
          : response;
      });
  }),
  { global: true },
);

export const layer = (options: Options) => {
  const router = Assembly.buildRouter(
    { port: options.port, origins: options.origins ?? [] },
    { dir: options.panelDir },
  );
  // Register devAutoLoginLayer after Router.layer so Security.layer stays outermost (Host/Origin checks run first).
  const routes = HttpRouter.serve(
    options.autoLogin === true ? devAutoLoginLayer.pipe(Layer.provide(router)) : router,
    Router.SERVE,
  );
  // The showcase writes months of history, so its clock starts in the past and catches up.
  const showcase = options.seed === "showcase" ? FakeShowcase.makeClock() : undefined;
  const seeded =
    options.seed === "none"
      ? Layer.empty
      : Layer.effectDiscard(
          Effect.flatMap(seed(showcase?.travel, accessLogOf(options)), (made) =>
            announce(options, made),
          ).pipe(Effect.orDie),
        );
  const server = NodeHttpServer.layer(NodeHttp.createServer, {
    host: "127.0.0.1",
    port: options.port,
    websocket: WebSocketTransport.serverOptions,
  });
  const store = storeOf(options.dataDir);
  return Layer.mergeAll(routes, seeded, Layer.effectDiscard(busywork)).pipe(
    Layer.provide(Assembly.background),
    Layer.provideMerge(server),
    Layer.provideMerge(domainOf(options)),
    Layer.provideMerge(NodeSettings.defaults),
    Layer.provideMerge(store),
    Layer.provide(Logger.liveKeepingLayer(LogFile.writer(logDirOf(options)).write)),
    Layer.provideMerge(NodeFileSystem.layer),
    Layer.provideMerge(NodePath.layer),
    Layer.provide(
      showcase === undefined ? Layer.empty : Layer.succeed(Clock.Clock, showcase.clock),
    ),
  );
};

export const tempDataDir = TestStore.dataDir;
