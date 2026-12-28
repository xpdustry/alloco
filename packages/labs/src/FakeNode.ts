import { type Catalog, type Ids, Ownership, SESSION_COOKIE } from "@alloco/contract";
import * as Logger from "@alloco/core/observability/Logger.ts";
import type { Resolved } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerStats } from "@alloco/runtime/engine/EngineTypes.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import * as LogFile from "@alloco/runtime/host/LogFile.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import { Authenticator } from "@alloco/server/access/Authenticator.ts";
import { Organisations } from "@alloco/server/access/Organisations.ts";
import type * as PrincipalLoader from "@alloco/server/access/PrincipalLoader.ts";
import * as Router from "@alloco/server/api/Router.ts";
import * as WebSocketTransport from "@alloco/server/api/WebSocketTransport.ts";
import * as Assembly from "@alloco/server/app/Assembly.ts";
import * as BuiltinRecipes from "@alloco/server/app/BuiltinRecipes.ts";
import * as BackupPolicies from "@alloco/server/backups/BackupPolicies.ts";
import { Backups } from "@alloco/server/backups/Backups.ts";
import * as FakeBuildKit from "@alloco/server/builds/FakeBuildKit.ts";
import { Projects } from "@alloco/server/catalog/Projects.ts";
import * as DnsCheck from "@alloco/server/domains/DnsCheck.ts";
import * as DomainsLayer from "@alloco/server/domains/DomainsLayer.ts";
import * as FakeCaddy from "@alloco/server/domains/FakeCaddy.ts";
import * as NodeIdentity from "@alloco/server/domains/NodeIdentity.ts";
import * as TestCloudflare from "@alloco/server/domains/TestCloudflare.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import * as Parser from "@alloco/server/recipes/format/Parser.ts";
import * as Recipes from "@alloco/server/recipes/Recipes.ts";
import { Volumes } from "@alloco/server/storage/Volumes.ts";
import * as VolumeSteps from "@alloco/server/storage/VolumeSteps.ts";
import * as KeyRing from "@alloco/server/store/KeyRing.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { MasterKey } from "@alloco/server/system/MasterKey.ts";
import * as NodeSettings from "@alloco/server/system/NodeSettings.ts";
import { EngineWatcher } from "@alloco/server/units/EngineWatcher.ts";
import * as FakeHelpers from "@alloco/server/units/FakeHelpers.ts";
import { UnitChanges } from "@alloco/server/units/UnitChanges.ts";
import { JOBS } from "@alloco/worker/WorkerJobs.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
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

import * as Core from "./FakeNodeCore.ts";
import * as FakeShowcase from "./FakeShowcase.ts";
import * as FakeUpdates from "./FakeUpdates.ts";

const FAKE_ADMIN = { username: "admin", password: "alloco-fake-admin" } as const;
const WORKER = "alloco/alloco:fake";
const GAME_IMAGE = "registry.example/paper@sha256:fake";
const APP_IMAGE = "registry.example/web:1";
/** RFC 5737 and RFC 3849 documentation addresses so ports format as full addresses without routing anywhere. */
const NODE = { name: "fake-node", addresses: ["203.0.113.7", "2001:db8::7"] };

const RECIPE = `
slug: paper
name: Paper
icon: paper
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
  readonly autoLogin?: boolean | undefined;
  /**
   * `showcase` seeds an organisation shaped like xpdustry's in place of the small default one;
   * `none` keeps what `dataDir` holds, as a node does when it restarts.
   */
  readonly seed?: "default" | "showcase" | "none" | undefined;
  /** S3 origins on loopback it may upload backups to. */
  readonly s3LoopbackOrigins?: ReadonlyArray<string> | undefined;
}

const IMAGE_USERS: Readonly<Record<string, string>> = {
  "/etc/passwd":
    "root:x:0:0:root:/root:/bin/bash\ndaemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\napp:x:1000:1000::/home/app:/bin/sh\n",
  "/etc/group": "root:x:0:\napp:x:1000:\n",
};

const WORLD_ARCHIVE = Core.fakeWorldArchive("a fake world");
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
  const { mountpoint } = yield* (yield* Engine).inspectVolume(mount.value.source);
  const host = yield* FakeHost.FakeHostControl;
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
  const { mountpoint } = yield* (yield* Engine).inspectVolume(mount.value.source);
  yield* (yield* FakeHost.FakeHostControl).addFile(
    `${mountpoint}/${compress.value.archive}`,
    WORLD_ARCHIVE,
  );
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

const BROKEN_BUILD = {
  exitCode: 1,
  logs: [
    "#1 [internal] load build definition from Dockerfile",
    "#2 [build 1/4] FROM docker.io/library/node:24-alpine",
    "#3 [build 2/4] RUN npm ci",
    "#3 1.204 npm error code ERESOLVE",
    "#3 1.204 npm error ERESOLVE could not resolve",
    '#3 ERROR: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1',
    "------",
    'ERROR: failed to solve: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1',
    "",
  ].join("\n"),
};

/** Builds of a Dockerfile named `*.slow.*` take a while, and of one named `*.broken.*` fail. */
const namedBuild = Effect.fn("FakeNode.namedBuild")(function* (
  resolved: Resolved,
  running: TestWorker.Running,
  slowly: ReturnType<typeof workingFor>,
) {
  const dockerfile = Option.getOrElse(FakeBuildKit.dockerfileOf(resolved), () => "");
  if (dockerfile.includes(".slow.")) {
    yield* running.say(
      "#1 [internal] load build definition from Dockerfile\n#2 [build 1/4] FROM docker.io/library/node:24-alpine\n#3 [build 2/4] RUN npm ci\n",
    );
    yield* slowly(() => Effect.void);
  }
  return dockerfile.includes(".broken.") ? Option.some(BROKEN_BUILD) : Option.none();
});

const helpersOf = (slowly: ReturnType<typeof workingFor>, showcase: boolean) =>
  Effect.fn("FakeNode.helpers")(function* (resolved: Resolved, running: TestWorker.Running) {
    const command = Arr.join(resolved.process.cmd ?? [], " ");
    const isWorker = AllocoWorker.isWorker(resolved.process.entrypoint);
    const changed = isWorker ? yield* changedFiles(resolved) : Option.none();
    if (Option.isSome(changed)) return changed.value;
    const archiving = isWorker && ARCHIVE_JOBS.has(resolved.process.cmd?.[0] ?? "");
    const job = archiving ? (resolved.process.cmd?.[1] ?? "") : "";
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
    const done = Option.firstSomeOf([
      yield* namedBuild(resolved, running, slowly),
      FakeHelpers.succeeded(resolved),
      FakeHelpers.refusesReplacing(resolved),
    ]);
    if (Option.isSome(done)) return done.value;
    if (archiving) {
      yield* packed(resolved);
      return {
        exitCode: 0,
        logs: `ran: ${command}\n${AllocoWorker.RESULT_PREFIX}{"status":"ok"}\n`,
      };
    }
    const padBytes = showcase
      ? FakeShowcase.backupBytes(Arr.map(resolved.mounts, (mount) => mount.source))
      : undefined;
    const fs = yield* FileSystem.FileSystem;
    yield* Core.writeBackupArchive(fs, resolved, WORLD_ARCHIVE, padBytes);
    const exit = /\bexit ([1-9]\d*)\s*$/u.exec(command)?.[1];
    return { exitCode: exit === undefined ? 0 : Number(exit), logs: `ran: ${command}\n` };
  }, Effect.orDie);

const slowOf = (options: Options) => options.slow ?? Duration.seconds(4);
const logDirOf = (options: Options) => `${options.dataDir}/${LogFile.DIRECTORY}`;
const accessLogOf = (options: Options) => `${options.dataDir}/gateway/access.log`;
const slowlyOf = ({ archives, ...options }: Options): ReturnType<typeof workingFor> =>
  archives === undefined ? workingFor(slowOf(options)) : () => archives;

const domainOf = (options: Options) =>
  Core.domainOf(
    {
      volumesDir: `${options.dataDir}/volumes`,
      managedDir: `${options.dataDir}/managed`,
      backupsDir: `${options.dataDir}/backups`,
      consoleDir: `${options.dataDir}/console`,
      logDir: logDirOf(options),
      workerImage: WORKER,
      update: { dataDir: options.dataDir },
      s3LoopbackOrigins: options.s3LoopbackOrigins,
    },
    {
      engine: TestWorker.scripted(helpersOf(slowlyOf(options), options.seed === "showcase")).pipe(
        Layer.provide(FakeHost.layer),
      ),
      host: FakeHost.layer,
      discord: Core.defaultDiscord,
      gateway: DomainsLayer.layer({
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
      selfContainers: FakeUpdates.selfContainers(options.dataDir, slowOf(options)),
      releases: FakeUpdates.releases,
    },
  );

const created = Effect.fn("FakeNode.created")(function* (
  principal: PrincipalLoader.Principal,
  projectId: Ids.ProjectId,
  input: Catalog.UnitCreate,
) {
  const change = yield* (yield* UnitChanges).create(principal, projectId, input);
  if (change.operationId !== null)
    yield* (yield* OperationRunner).awaitOperation(change.operationId);
});

const WORLD_FILES: ReadonlyArray<Core.SeedFile> = [
  { path: "eula.txt", ago: 12 * Core.DAY, content: "eula=true\n" },
  { path: "server.properties", ago: 2 * Core.HOUR, content: "motd=Welcome to the fake node\n" },
  { path: "world", ago: 5 * Core.MINUTE },
  { path: "world/level.dat", ago: 5 * Core.MINUTE, content: "a fake world" },
  { path: "logs", ago: 3 * Core.MINUTE },
  {
    path: "logs/latest.log",
    ago: 3 * Core.MINUTE,
    content: '[INFO] Done (3.2s)! For help, type "help"\n',
  },
];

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
  const images = [
    GAME_IMAGE,
    APP_IMAGE,
    ...(yield* shippedImages),
    ...(showcase ? FakeShowcase.IMAGES : []),
  ];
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
  const login = () => authenticator.login(FAKE_ADMIN.username, Redacted.make(FAKE_ADMIN.password));
  const admin = (yield* login()).principal;
  const { fingerprint } = yield* KeyRing.KeyRing;
  yield* (yield* MasterKey).confirm(admin, { fingerprint });
  if (showcase) {
    yield* BuiltinRecipes.seed(BuiltinRecipes.DEFAULT_DIR);
    yield* FakeShowcase.seed(
      Effect.map(login(), (fresh) => fresh.principal),
      org,
      travel,
      accessLog,
    );
    return { org };
  }

  const project = yield* (yield* Projects).create(admin, org, { name: "survival" });
  const volumes = yield* Volumes;
  const world = yield* volumes.create(admin, project.id, {
    name: "world",
    capBytes: 2048 * Core.MiB,
    ownerUid: 1000,
    ownerGid: 1000,
  });
  const operationRunner = yield* OperationRunner;
  const preparing = yield* VolumeSteps.prepare(admin, world, { workerImage: WORKER });
  yield* operationRunner.awaitOperation(preparing);
  yield* Core.seedVolumeFiles(world.id, WORLD_FILES);
  const policy = yield* BackupPolicies.create(admin, org, {
    name: "nightly",
    tiers: { daily: 7, weekly: 4 },
    destination: { kind: "local" },
  });
  const { value: seeded } = yield* volumes.get(admin, world.id);
  yield* volumes.setBackupPolicy(admin, world.id, {
    backupPolicyId: policy.id,
    revision: seeded.revision,
  });
  const firstBackup = yield* (yield* Backups).scheduled(world.id);
  yield* operationRunner.awaitOperation(firstBackup);

  const recipe = yield* Recipes.create(admin, {
    slug: "paper",
    name: "Paper",
    yaml: RECIPE,
  });
  yield* BuiltinRecipes.seed(BuiltinRecipes.DEFAULT_DIR);
  const appUser = { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) };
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
    process: { image: APP_IMAGE, user: appUser, cmd: ["serve", "--port", "8080"] },
    ports: [{ containerPort: 8080, protocol: "tcp", http: true }],
  });
  // A cutover under way: the server being replaced still holds 25565 outside alloco.
  yield* (yield* Organisations).addPortRange(admin, org, { fromPort: 25565, toPort: 25565 });
  const host = yield* FakeHost.FakeHostControl;
  yield* host.holdPort("tcp", 25565, true);
  yield* host.holdPort("udp", 25565, true);
  yield* created(admin, project.id, {
    name: "lobby",
    kind: "app",
    process: { image: APP_IMAGE, user: appUser, cmd: ["serve", "--port", "25565"] },
    ports: [
      { containerPort: 25565, protocol: "tcp", hostPort: 25565 },
      { containerPort: 25565, protocol: "udp", hostPort: 25565 },
    ],
  });
  return { org };
});

const wander = (value: number, step: number, low: number, high: number, roll: number) =>
  Math.min(high, Math.max(low, value + (roll - 0.5) * step));

/** Running servers on the fake node do a little work, so their usage charts have something to draw. */
const busywork = Effect.gen(function* () {
  const engine = yield* Engine;
  const control = yield* FakeEngineControl;
  const loads = new Map<string, { cpu: number; stats: ContainerStats }>();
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
      const { memoryBytes: limit } = yield* control.limitsOf(container.id);
      const ceiling = limit > 0 ? Math.min(700 * Core.MiB, limit * 0.8) : 700 * Core.MiB;
      const burst = (spike ?? 1) < 0.15 ? 40_000 : 0;
      load.stats = {
        networks: {
          rxBytes: load.stats.networks.rxBytes + Math.round((rx ?? 0) * 3_000 + burst / 4),
          txBytes: load.stats.networks.txBytes + Math.round((tx ?? 0) * 6_000 + burst),
        },
        cpuUsageNanos: load.stats.cpuUsageNanos + Math.round(load.cpu * 1e9),
        memoryBytes: Math.round(
          wander(
            load.stats.memoryBytes || 300 * Core.MiB,
            24 * Core.MiB,
            120 * Core.MiB,
            ceiling,
            ram ?? 0.5,
          ),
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

const devAutoLoginLayer = HttpRouter.middleware(
  Effect.gen(function* () {
    const authenticator = yield* Authenticator;
    return (httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const path = request.url.split("?", 1)[0] ?? "";
        if (
          request.method === "POST" &&
          (path === "/v1/auth/logout" || path === "/v1/auth/login")
        ) {
          const response = yield* httpEffect;
          if (response.status < 200 || response.status >= 300) return response;
          return yield* Effect.orDie(
            path === "/v1/auth/logout"
              ? HttpServerResponse.setCookie(
                  response,
                  DEV_SIGNED_OUT_COOKIE,
                  "1",
                  DEV_COOKIE_OPTIONS,
                )
              : HttpServerResponse.expireCookie(
                  response,
                  DEV_SIGNED_OUT_COOKIE,
                  DEV_COOKIE_OPTIONS,
                ),
          );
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
  // Register devAutoLoginLayer after Router.layer so Security.layer stays outermost.
  const routes = HttpRouter.serve(
    options.autoLogin === true ? devAutoLoginLayer.pipe(Layer.provide(router)) : router,
    Router.SERVE,
  );
  const showcase = options.seed === "showcase" ? FakeShowcase.makeClock() : undefined;
  const seeded =
    options.seed === "none"
      ? Layer.empty
      : Layer.effectDiscard(
          Effect.flatMap(seed(showcase?.travel, accessLogOf(options)), (made) =>
            announce(options, made),
          ).pipe(Effect.orDie),
        );
  return Layer.mergeAll(routes, seeded, Layer.effectDiscard(busywork)).pipe(
    Layer.provide(Assembly.background),
    Layer.provideMerge(WebSocketTransport.layer(options.port)),
    Layer.provideMerge(domainOf(options)),
    Layer.provideMerge(NodeSettings.defaults),
    Layer.provideMerge(Core.storeOf(options.dataDir)),
    Layer.provide(Logger.liveKeepingLayer(LogFile.writer(logDirOf(options)).write)),
    Layer.provideMerge(BunFileSystem.layer),
    Layer.provideMerge(BunPath.layer),
    Layer.provide(
      showcase === undefined ? Layer.empty : Layer.succeed(Clock.Clock, showcase.clock),
    ),
  );
};

export const tempDataDir = TestStore.dataDir;
