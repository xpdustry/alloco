import * as BunSqlite from "bun:sqlite";

import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import * as EngineLive from "@alloco/runtime/engine/LiveEngine.ts";
import * as SelfContainers from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import * as Host from "@alloco/runtime/host/Host.ts";
import * as HostBinary from "@alloco/server/system/HostBinary.ts";
import * as InstallSettings from "@alloco/server/system/InstallSettings.ts";
import * as TestUpdater from "@alloco/server/system/TestUpdater.ts";
import {
  failedLogOf,
  nodeSpec,
  probeReady,
  sha256Of,
  UPDATE_LABEL,
} from "@alloco/server/system/UpdateParts.ts";
import * as UpdateRecord from "@alloco/server/system/UpdateRecord.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as CheckoutImages from "./CheckoutImages.ts";
import * as Lab from "./Lab.ts";

const PORT = 4186;
const NAME = "alloco-lab-node";
const isImageId = Schema.is(ImageId);
const decodeImageId = Schema.decodeUnknownEffect(ImageId);

const platform = Layer.mergeAll(
  Host.layer(),
  SelfContainers.layer({ socketPath: EngineLive.DEFAULT_SOCKET }),
  Lab.logged,
  BunServices.layer,
  Client.layer,
);

/** v3's migration: a table a rollback must take away with the store it restores. v3 then exits. */
const MIGRATION = `import { Database } from "bun:sqlite";
const db = new Database(process.env.ALLOCO_DATA_DIR + "/alloco.db");
db.exec("CREATE TABLE IF NOT EXISTS lab_v3_marker (note TEXT)");
db.close();`;

/** Only 0.0.0 and YYYY.M.BUILD can be stamped into a binary. */
const versionOf = (minor: number) => `2027.1.${minor}`;

/** Shorter than the 15 s production default; these tests verify settle watching, not its duration. */
const SETTLE_SECONDS = 2;

/**
 * This checkout's image stamped as `versionOf(minor)`, run as it ships; v3 migrates, then exits without
 * serving, and v4 serves with an engine socket that is not there: alive, never ready. v5 is v4, but
 * has the store locked for longer than any boot before it boots.
 */
const buildNode = Effect.fn("buildNode")(function* (minor: number) {
  const { nodeImage } = yield* Lab.settings;
  const tag = `alloco-lab/v${minor}:checkout`;
  yield* CheckoutImages.buildCheckoutImage(CheckoutImages.CHECKOUT_IMAGES.worker, {
    tag,
    version: versionOf(minor),
  });
  const shipped = yield* Lab.imageId(tag);
  if (minor < 3) return yield* decodeImageId(shipped);
  const serve = "ALLOCO_CONTAINERD_SOCKET=/nowhere/containerd.sock exec alloco serve";
  const entry =
    minor === 3
      ? "bun /lab/migrate.mjs && exit 1"
      : minor === 4
        ? serve
        : `flock --timeout 1 "$ALLOCO_DATA_DIR/store.lock" sleep 4; ${serve}`;
  const dockerfile = [
    `FROM ${tag}`,
    // `Lab.build` reuses an image by its Dockerfile, which must change with the checkout's.
    `LABEL alloco-lab.shipped=${shipped}`,
    `COPY --from=${nodeImage} /usr/local/bin/bun /usr/local/bin/bun`,
    `COPY <<'MIGRATION' /lab/migrate.mjs\n${MIGRATION}\nMIGRATION`,
    `ENTRYPOINT ${entry}`,
  ].join("\n");
  return yield* Effect.flatMap(Lab.build(`alloco-lab/broken-v${minor}`, dockerfile), decodeImageId);
});

class NotYet extends Schema.TaggedError<NotYet>()("NotYet", { detail: Schema.String }) {}

const named = (name: string) =>
  Effect.flatMap(SelfContainers.SelfContainers, (containers) => containers.inspect(name));
const nodeNamed = (name: string) => Effect.flatMap(named(name), Effect.fromOption);

/** The node on `port` once it answers ready as `version`: what it reports. */
const readyAt = (port: number, name: string, version: string) =>
  Lab.eventually(
    probeReady(`http://127.0.0.1:${port}`).pipe(
      Effect.flatMap((report) =>
        Option.isSome(report) && report.value.ready && report.value.version === version
          ? Effect.succeed(report.value)
          : NotYet.make({
              detail: `${version} is not ready yet: ${Option.isSome(report) ? `${report.value.version}, ready ${String(report.value.ready)}` : "no answer"}`,
            }),
      ),
    ),
  ).pipe(
    Effect.tapError((error) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const node = yield* Effect.flatMap(named(name), Effect.fromOption);
        const log = yield* fs.readFileString(node.logPath);
        yield* Effect.logError(`${name}: ${error.message}`, log.slice(-8000));
      }).pipe(Effect.ignore),
    ),
  );

const answering = (version: string) => readyAt(PORT, NAME, version);

const FIRE_NAME = "alloco-lab-fire";
const FIRE_PORT = 4187;
const LATE_NAME = "alloco-lab-late";
const LATE_PORT = 4191;

/** Every container this lab makes, whatever the updater renames it to. */
const mine = (label: string) =>
  Effect.flatMap(SelfContainers.SelfContainers, (containers) =>
    Effect.map(
      containers.list,
      Arr.filter(({ labels }) => labels["alloco-lab"] === label),
    ),
  );
const removeMine = Effect.fn("removeMine")(
  function* (label: string) {
    const containers = yield* SelfContainers.SelfContainers;
    for (const { id } of yield* mine(label)) yield* containers.remove(id);
  },
  (removal) => Effect.ignore(removal),
);

/** What `alloco install` would write for a node of this lab. */
const launchOf = Effect.fn("launchOf")(function* (name: string, port: number, label: string) {
  const fs = yield* FileSystem.FileSystem;
  const containers = yield* SelfContainers.SelfContainers;
  const root = yield* Lab.scratch(`${label}-`);
  const layout = InstallSettings.layoutOf(root);
  for (const { path: directory, readable } of InstallSettings.ownDirectories(layout)) {
    yield* fs.makeDirectory(directory, { recursive: true, mode: readable ? 0o755 : 0o700 });
  }
  const storageDir = yield* containers.storageDir;
  const installed = InstallSettings.launchSettingsOf({
    layout,
    name,
    port,
    containerdSocket: EngineLive.DEFAULT_SOCKET,
    storageDir,
    // A gateway would bind 80 and 443.
    gatewayImage: undefined,
    builderImage: undefined,
    nodeAddresses: "127.0.0.1",
    origins: "",
    s3LoopbackOrigins: "",
    addressPool: "",
  });
  const launch = {
    ...installed,
    labels: { "alloco-lab": label },
  };
  const launchJson = yield* Lab.encodeJson(launch);
  yield* fs.writeFileString(layout.launchFile, launchJson, { mode: 0o600 });
  yield* Effect.addFinalizer(() => removeMine(label));
  yield* Effect.addFinalizer(() =>
    Effect.ignore(fs.remove(layout.stateDir, { recursive: true, force: true })),
  );
  return { launch, data: layout.dataDir, settingsFile: layout.launchFile, layout };
});

/** The host's own `alloco`, run as an operator does. */
const hostRuns = Effect.fn("hostRuns")(function* (binary: string, version: string) {
  const ran = yield* Lab.hostRun(binary, ["--version"]);
  assert.strictEqual(ran.output.trim(), `alloco v${version}`);
  const fs = yield* FileSystem.FileSystem;
  const beside = yield* fs.readDirectory(binary.slice(0, binary.lastIndexOf("/")));
  assert.sameMembers(beside, ["alloco", "alloco.node"]);
});

/** The output of every node that writes under `logDir`, kept after its container is removed. */
const collected = Effect.fn("collected")(function* (logDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const texts = new Map<string, string>();
  const read = Effect.gen(function* () {
    for (const file of yield* fs.readDirectory(logDir)) {
      const text = yield* fs.readFileString(`${logDir}/${file}`);
      if (text.length > (texts.get(file)?.length ?? 0)) texts.set(file, text);
    }
  }).pipe(Effect.ignore);
  yield* Effect.forkScoped(Lab.watch(read, "50 millis"));
  return { texts: Effect.as(read, texts) };
});

/**
 * The last release that knows nothing of the machine. Its `alloco` may be the one on the host
 * when an update of the machine is cut short, and reads the record by its stage.
 */
const BEFORE = {
  version: "2026.12.14",
  sha256: {
    x64: "766488375782585084e282e3cf33434a714c1ed36356d80ecd2c7f5526ab1ea9",
    arm64: "422e599f837c13a74b51db62b60b77bf53d3e2a6515aaf21067e2ca12f9a1e88",
  },
} as const;

const Recorded = Schema.Struct({
  machine: Schema.Struct({ state: Schema.Struct({ _tag: Schema.String }) }),
});
const decodeRecorded = Schema.decodeUnknownEffect(Schema.fromJsonString(Recorded));

/** The `alloco` of that release, kept in the lab's directory from one run to the next. */
const releasedBefore = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { dir } = yield* Lab.settings;
  const machine = yield* Lab.host("uname", ["-m"]);
  const arch = machine === "aarch64" ? "arm64" : "x64";
  const binary = `${dir}/alloco-${BEFORE.version}-${arch}`;
  const isKept = (yield* fs.exists(binary)) && (yield* sha256Of(binary)) === BEFORE.sha256[arch];
  if (!isKept) {
    const url = `https://github.com/xpdustry/alloco/releases/download/v${BEFORE.version}/alloco-linux-${arch}`;
    yield* Lab.host("curl", ["-fsSL", "--retry", "3", "-o", binary, url]);
    yield* fs.chmod(binary, 0o755);
  }
  const sum = yield* sha256Of(binary);
  assert.strictEqual(sum, BEFORE.sha256[arch]);
  return binary;
});

layer(platform, { excludeTestServices: true })("Lab 4: updater and recovery", (it) => {
  it.effect("drives alloco's own containers through the engine API", () =>
    Effect.gen(function* () {
      const containers = yield* SelfContainers.SelfContainers;
      const noContainer = yield* containers.inspect("alloco-lab-absent");
      const noImage = yield* containers.inspectImage("alloco-lab/absent:none");
      assert.isTrue(Option.isNone(noContainer) && Option.isNone(noImage));
      const { caddyImage } = yield* Lab.settings;
      yield* Lab.imageId(caddyImage);
      const image = yield* Effect.flatMap(containers.inspectImage(caddyImage), Effect.fromOption);
      assert.isTrue(isImageId(image.id));

      const name = "alloco-lab-self";
      // By label: the container is renamed on the way, and a failure may leave it either way.
      yield* Effect.addFinalizer(() => removeMine("self"));
      const logDir = yield* Lab.scratch("self-");
      const id = yield* containers.create({
        name,
        image: image.id,
        // Caddy exits at once when its admin socket's folder is missing.
        env: { LAB: "real", CADDY_ADMIN: "localhost:2019" },
        mounts: [],
        logDir,
        labels: { "alloco-lab": "self" },
        restartPolicy: "no",
      });
      const made = yield* nodeNamed(id);
      assert.deepStrictEqual(
        [made.name, made.restartPolicy, made.running, made.imageId, made.env["LAB"]],
        [name, "no", false, image.id, "real"],
      );

      yield* containers.start(id);
      yield* containers.start(id);
      const started = yield* nodeNamed(id);
      assert.isTrue(started.running);
      yield* containers.stop(id, { timeoutSeconds: 1 });
      yield* containers.stop(id, { timeoutSeconds: 1 });
      const stopped = yield* nodeNamed(id);
      assert.isFalse(stopped.running);
      yield* containers.rename(id, `${name}-renamed`);
      yield* containers.setRestartPolicy(id, "always");
      const renamed = yield* nodeNamed(`${name}-renamed`);
      assert.deepStrictEqual([renamed.id, renamed.restartPolicy], [id, "always"]);
      yield* containers.remove(id);
      const removed = yield* containers.inspect(id);
      assert.isTrue(Option.isNone(removed));
    }),
  );

  it.effect("starts a container that something else is starting or stopped starting", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const containers = yield* SelfContainers.SelfContainers;
      const { caddyImage } = yield* Lab.settings;
      yield* Lab.imageId(caddyImage);
      const image = yield* Effect.flatMap(containers.inspectImage(caddyImage), Effect.fromOption);
      yield* Effect.addFinalizer(() => removeMine("raced"));
      const logDir = yield* Lab.scratch("raced-");
      const id = yield* containers.create({
        name: "alloco-lab-raced",
        image: image.id,
        env: { CADDY_ADMIN: "localhost:2020" },
        mounts: [],
        logDir,
        labels: { "alloco-lab": "raced" },
        restartPolicy: "no",
      });

      // What containerd leaves for a moment when the client of a `Tasks.Create` is killed.
      const bundle = `/run/containerd/io.containerd.runtime.v2.task/alloco/${id}`;
      yield* fs.makeDirectory(bundle);
      const starting = yield* Effect.forkChild(containers.start(id));
      const early = yield* Effect.timeoutOption(Fiber.join(starting), "1 second");
      assert.isTrue(Option.isNone(early), "waits for the other start");
      yield* fs.remove(bundle, { recursive: true });
      yield* Fiber.join(starting);
      const waited = yield* nodeNamed(id);
      assert.isTrue(waited.running);
      yield* containers.stop(id, { timeoutSeconds: 1 });

      for (let round = 0; round < 10; round += 1) {
        yield* Effect.all([containers.start(id), containers.start(id), containers.start(id)], {
          concurrency: "unbounded",
        });
        const raced = yield* nodeNamed(id);
        assert.isTrue(raced.running, `round ${round}`);
        yield* containers.stop(id, { timeoutSeconds: 1 });
      }
    }),
  );

  it.effect.each(TestUpdater.RUNNERS)(
    "updates to done and rolls a broken build back, run by %s",
    (by) =>
      Effect.gen(function* () {
        const run = TestUpdater.runBy(by);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const containers = yield* SelfContainers.SelfContainers;
        const worker = yield* Lab.workerImage;
        const [v1, v2, v3] = yield* Effect.all([buildNode(1), buildNode(2), buildNode(3)], {
          concurrency: "unbounded",
        });
        const { launch, data, settingsFile, layout } = yield* launchOf(NAME, PORT, "updater");
        yield* HostBinary.place(layout.binDir, v1);
        yield* hostRuns(layout.binary, versionOf(1));
        const { texts: logs } = yield* collected(launch.logDir);

        // v1, started by hand: no digest of its own, as a node from before any update.
        const first = yield* containers.create(nodeSpec(launch, { id: v1, digest: undefined }));
        yield* containers.start(first);
        const v1Report = yield* answering(versionOf(1));
        assert.strictEqual(v1Report.buildId, versionOf(1));

        const done = yield* run({
          dataDir: data,
          updateId: "lab-v1-v2",
          // Only the builder: a gateway image would make these nodes bind 80 and 443.
          target: { image: v2, version: versionOf(2), digest: v2, builderImage: worker },
          settingsFile,
          deadlineSeconds: 60,
          settleSeconds: SETTLE_SECONDS,
          container: NAME,
        });
        assert.strictEqual(done.stage, "done");
        yield* hostRuns(layout.binary, versionOf(2));
        const released = yield* fs.readFileString(settingsFile);
        assert.include(released, `"ALLOCO_BUILDER_IMAGE":"${worker}"`);
        const v2Report = yield* answering(versionOf(2));
        assert.strictEqual(v2Report.buildId, v2);
        const swapped = yield* nodeNamed(NAME);
        assert.strictEqual(swapped.imageId, v2);
        assert.strictEqual(swapped.restartPolicy, "always");
        assert.strictEqual(swapped.env["ALLOCO_UPDATE_ID"], "lab-v1-v2");
        const old = yield* named(first);
        assert.isTrue(Option.isNone(old), "the old container is gone");

        // With the update done, the boot guard lets the new node boot again.
        yield* containers.stop(swapped.id, { timeoutSeconds: 10 });
        yield* containers.start(swapped.id);
        yield* answering(versionOf(2));

        const rolledBack = yield* run({
          dataDir: data,
          updateId: "lab-v2-v3",
          target: { image: v3, version: versionOf(3), digest: v3, builderImage: v1 },
          settingsFile,
          deadlineSeconds: 10,
          container: NAME,
        });
        // v3 ran its migration and exited: only then did it reach the store.
        assert.strictEqual(rolledBack.stage, "rolled_back", rolledBack.failure ?? "");
        assert.include(rolledBack.failure, `${versionOf(3)} failed to start`);
        // It exited, so the check failed at once, and only its log stays.
        assert.include(rolledBack.failure, "during startup");
        const failedLog = failedLogOf(launch, "lab-v2-v3");
        assert.include(rolledBack.failure, failedLog);
        const isKept = yield* fs.exists(failedLog);
        assert.isTrue(isKept);
        // The rollback put back the launch settings v2 ran with, its builder image too.
        const putBack = yield* fs.readFileString(settingsFile);
        assert.strictEqual(putBack, released);
        yield* answering(versionOf(2));
        yield* hostRuns(layout.binary, versionOf(2));
        // The previous version runs in a container made again, never the one the update stopped.
        const restored = yield* nodeNamed(NAME);
        assert.strictEqual(restored.imageId, v2);
        assert.notStrictEqual(restored.id, swapped.id);
        assert.strictEqual(restored.labels[UPDATE_LABEL], "lab-v2-v3.previous");
        assert.strictEqual(restored.restartPolicy, "always");
        yield* containers.stop(restored.id, { timeoutSeconds: 10 });
        const database = path.join(data, "alloco.db");
        const store = new BunSqlite.Database(database, { readonly: true });
        const marker = store
          .prepare<Record<string, unknown>, []>(
            "SELECT name FROM sqlite_master WHERE name = 'lab_v3_marker'",
          )
          .all();
        store.close();
        assert.deepStrictEqual(marker, [], "the rollback restored the store from before v3");

        const texts = yield* logs;
        const own = yield* fs.readFileString(path.join(data, "log", "alloco.log"));
        const boots = Arr.flatMap(own.split("\n"), (line) =>
          line.includes('"message":"node.boot"')
            ? [/"version":"(?<version>[^"]+)"/u.exec(line)?.groups?.["version"]]
            : [],
        );
        assert.deepStrictEqual(boots, Arr.map([1, 2, 2, 2], versionOf), "v3 only migrated");
        assert.notInclude(own, Lab.LOCK_ORDER_VIOLATION);
        for (const [file, text] of texts) assert.notInclude(text, '"level":"INFO"', file);
        for (const [file, text] of texts) assert.notInclude(text, Lab.LOCK_ORDER_VIOLATION, file);
        yield* Lab.noLockOrderViolations;
      }),
  );

  it.effect.each(TestUpdater.RUNNERS)(
    "ends on a ready node or the previous one, ready again, whatever is killed or pruned, run by %s",
    (by) =>
      Effect.gen(function* () {
        const containers = yield* SelfContainers.SelfContainers;
        const [v1, v2, v4] = yield* Effect.all([buildNode(1), buildNode(2), buildNode(4)], {
          concurrency: "unbounded",
        });
        const { launch, data, settingsFile, layout } = yield* launchOf(
          FIRE_NAME,
          FIRE_PORT,
          "fire",
        );
        yield* HostBinary.place(layout.binDir, v1);
        const ready = (version: string) => readyAt(FIRE_PORT, FIRE_NAME, version);
        const update = (
          updateId: string,
          image: string,
          version: string,
          settleSeconds = SETTLE_SECONDS,
        ) =>
          TestUpdater.runBy(by)({
            dataDir: data,
            updateId,
            target: { image, version, digest: image },
            settingsFile,
            deadlineSeconds: 30,
            settleSeconds,
            container: FIRE_NAME,
          });
        const recorded = Effect.flatMap(UpdateRecord.read(data), Effect.fromOption);
        /** At most one node of this lab runs, whatever the instant. */
        const fenced = Effect.gen(function* () {
          const nodes = yield* mine("fire");
          const running = Arr.filter(nodes, (node) => node.running);
          assert.isAtMost(running.length, 1);
        });
        const ticketAtName = Effect.map(containers.inspect(FIRE_NAME), (found) =>
          Option.getOrUndefined(Option.map(found, (node) => node.labels[UPDATE_LABEL])),
        );

        const first = yield* containers.create(nodeSpec(launch, { id: v1, digest: undefined }));
        yield* containers.start(first);
        yield* ready(versionOf(1));

        yield* Lab.kill(first);
        yield* ready(versionOf(1));
        // A node stopped by hand stays down, and the updater says so instead of updating nothing.
        yield* containers.stop(first, { timeoutSeconds: 10 });
        const refused = yield* Effect.flip(update("fire-stopped", v2, versionOf(2)));
        assert.include(refused.message, `alloco node start ${FIRE_NAME}`);
        yield* containers.start(first);
        yield* ready(versionOf(1));

        // The updater's own process killed once the candidate exists: the next run finishes it.
        const updater = "alloco-lab-fire-updater";
        yield* Effect.addFinalizer(() => Effect.ignore(Lab.removeByHand(updater)));
        const v2Name = yield* Lab.imageName(v2);
        /** `alloco …` in a container of its own, as the node starts its updater. */
        const tool = (name: string, options: ReadonlyArray<string>, args: ReadonlyArray<string>) =>
          Lab.ctr([
            "run",
            ...options,
            "--net-host",
            "--with-ns=pid:/proc/1/ns/pid",
            "--privileged",
            ...Arr.map(
              [
                ...Arr.filter(launch.mounts, ({ target }) => !target.startsWith("/etc/")),
                { source: layout.binDir, target: layout.binDir, readOnly: false },
              ],
              ({ source, target, readOnly }) =>
                `--mount=type=bind,src=${source},dst=${target},options=rbind:rslave:${readOnly ? "ro" : "rw"}`,
            ),
            ...Arr.map(Object.entries(launch.env), ([key, value]) => `--env=${key}=${value}`),
            v2Name,
            name,
            "alloco",
            ...args,
          ]);
        yield* tool(
          updater,
          ["--detach", "--null-io"],
          [
            "update",
            "run",
            "--data-dir",
            data,
            "--settings-file",
            settingsFile,
            "--container",
            FIRE_NAME,
            "--update-id",
            "fire-killed-updater",
            "--target-image",
            v2,
            "--target-version",
            versionOf(2),
            "--target-digest",
            v2,
          ],
        );
        yield* Lab.eventually(
          Effect.gen(function* () {
            const record = yield* recorded;
            const ticket = yield* ticketAtName;
            if (record.backup !== null && ticket === "fire-killed-updater") return;
            return yield* NotYet.make({ detail: `${record.stage}, ${String(ticket)} at the name` });
          }),
        );
        yield* Lab.kill(updater);
        yield* fenced;
        const left = yield* recorded;
        assert.strictEqual(left.stage, "running");
        const resumed = yield* Lab.hostRun(layout.binary, ["update", "resume"]);
        assert.strictEqual(resumed.code, 0, resumed.output);
        const finished = yield* recorded;
        assert.strictEqual(finished.updateId, left.updateId);
        assert.strictEqual(finished.stage, "done", finished.failure ?? "");
        yield* hostRuns(layout.binary, versionOf(2));
        yield* ready(versionOf(2));
        yield* fenced;

        // The candidate killed while it is checked: the update rolls back to v2, made again.
        const candidateKilled = yield* Effect.forkChild(
          update("fire-killed-candidate", v1, versionOf(1), 60),
        );
        yield* Lab.eventually(
          Effect.gen(function* () {
            const ticket = yield* ticketAtName;
            const report = yield* probeReady(`http://127.0.0.1:${FIRE_PORT}`);
            if (
              ticket === "fire-killed-candidate" &&
              Option.exists(report, (found) => found.ready)
            ) {
              return;
            }
            return yield* NotYet.make({ detail: `${String(ticket)} at the name, not ready yet` });
          }),
        );
        yield* Lab.kill((yield* nodeNamed(FIRE_NAME)).id);
        const afterKill = yield* Fiber.join(candidateKilled);
        assert.strictEqual(afterKill.stage, "rolled_back");
        yield* ready(versionOf(2));
        const revived = yield* nodeNamed(FIRE_NAME);
        assert.strictEqual(revived.imageId, v2);
        assert.strictEqual(
          revived.env["ALLOCO_UPDATE_ID"],
          UpdateRecord.ticketOf("fire-killed-candidate", "previous"),
        );
        yield* fenced;

        // A candidate that answers its liveness but cannot reach containerd is never taken.
        const blind = yield* update("fire-no-engine", v4, versionOf(4));
        assert.strictEqual(blind.stage, "rolled_back");
        assert.include(blind.failure, "engine:");
        yield* ready(versionOf(2));
        const status = yield* recorded;
        assert.strictEqual(status.stage, "rolled_back");
        yield* hostRuns(layout.binary, versionOf(2));
        yield* fenced;
        yield* Lab.noLockOrderViolations;
      }),
  );

  it.effect.each(TestUpdater.RUNNERS)(
    "rolls back though the release that failed starts again at each step, run by %s",
    (by) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* Host.Host;
        const containers = yield* SelfContainers.SelfContainers;
        const [v1, v5] = yield* Effect.all([buildNode(1), buildNode(5)], {
          concurrency: "unbounded",
        });
        const { launch, data, settingsFile, layout } = yield* launchOf(
          LATE_NAME,
          LATE_PORT,
          "late",
        );
        yield* HostBinary.place(layout.binDir, v1);
        const first = yield* containers.create(nodeSpec(launch, { id: v1, digest: undefined }));
        yield* containers.start(first);
        const ready = readyAt(LATE_PORT, LATE_NAME, versionOf(1));
        yield* ready;

        const updateId = "late-v1-v5";
        const previousTicket = UpdateRecord.ticketOf(updateId, "previous");
        /**
         * The candidate's process without its container, as when containerd was starting it while it
         * was removed: the same image, ticket and store.
         */
        const late = yield* containers.create({
          ...nodeSpec(launch, { id: v5, digest: v5 }, { updateId, role: "candidate" }),
          name: `${LATE_NAME}-process`,
          restartPolicy: "no",
        });
        const ended = Lab.eventually(
          Effect.filterOrFail(
            Effect.flatMap(containers.inspect(late), Effect.fromOption),
            ({ running }) => !running,
            () => NotYet.make({ detail: "the late process still runs" }),
          ),
        );
        const storeLock = `${data}/store.lock`;
        /** Starts the late process and waits until it has the store locked. */
        const startAgain = Effect.gen(function* () {
          yield* ended;
          yield* containers.start(late);
          yield* Lab.eventually(
            Effect.scoped(host.acquireStoreLock(storeLock)).pipe(
              Effect.flip,
              Effect.mapError(() => NotYet.make({ detail: "the store is not locked" })),
            ),
            { every: "20 millis" },
          );
        }).pipe(Effect.orDie);

        const isRollingBack = ({ stage }: UpdateRecord.UpdateRecord) => stage === "rolling_back";
        const steps: Array<string> = [];
        const once = (step: string, effect: Effect.Effect<void>) =>
          Effect.suspend(() => {
            if (steps.includes(step)) return Effect.void;
            steps.push(step);
            return effect;
          });
        const hasTicket = (id: string, ticket: string) =>
          Effect.map(
            containers.inspect(id),
            Option.exists(({ labels }) => labels[UPDATE_LABEL] === ticket),
          );
        const rolledBack = yield* Effect.forkChild(
          TestUpdater.runBy(by)({
            dataDir: data,
            updateId,
            target: { image: v5, version: versionOf(5), digest: v5 },
            settingsFile,
            deadlineSeconds: 30,
            stopTimeoutSeconds: 1,
            container: LATE_NAME,
          }).pipe(
            Effect.provideService(SelfContainers.SelfContainers, {
              ...containers,
              stop: Effect.fnUntraced(function* (id, options) {
                yield* containers.stop(id, options);
                if (!(yield* hasTicket(id, updateId))) return;
                // As containerd leaves it when it writes back the labels from before the stop.
                const watched = Effect.andThen(
                  containers.setRestartPolicy(id, "always"),
                  containers.start(id),
                );
                yield* once("stopped", Effect.orDie(watched));
              }),
              start: Effect.fnUntraced(function* (id) {
                if (yield* hasTicket(id, previousTicket)) {
                  yield* once("previous node starts", startAgain);
                }
                yield* containers.start(id);
              }),
            }),
            Effect.provideService(Host.Host, {
              ...host,
              acquireStoreLock: Effect.fnUntraced(function* (path) {
                const found = yield* UpdateRecord.read(data).pipe(
                  Effect.provideService(Host.Host, host),
                  Effect.orDie,
                );
                if (path === storeLock && Option.exists(found, isRollingBack)) {
                  yield* once("restore", startAgain);
                }
                yield* host.acquireStoreLock(path);
              }),
            }),
          ),
        );
        const database = `${data}/alloco.db`;
        yield* Lab.eventually(
          Effect.filterOrFail(
            probeReady(`http://127.0.0.1:${LATE_PORT}`),
            (report) => Option.isSome(report) && report.value.version === versionOf(5),
            () => NotYet.make({ detail: "the candidate does not serve yet" }),
          ),
        );
        const writes = new BunSqlite.Database(database);
        writes.run("CREATE TABLE lab_v5_marker (note TEXT)");
        writes.close();

        const record = yield* Fiber.join(rolledBack);
        assert.strictEqual(record.stage, "rolled_back", record.failure ?? "");
        assert.deepStrictEqual(steps, ["stopped", "restore", "previous node starts"]);
        yield* ready;
        const previous = yield* nodeNamed(LATE_NAME);
        assert.strictEqual(previous.labels[UPDATE_LABEL], previousTicket);

        // Once more with nothing in its way but the record: the previous node is down.
        yield* containers.stop(previous.id, { timeoutSeconds: 10 });
        yield* startAgain;
        const failed = yield* ended;
        const left = yield* mine("late");
        assert.sameMembers(
          left.map(({ id }) => id),
          [previous.id, late],
        );
        const log = yield* fs.readFileString(failed.logPath);
        assert.include(log, "was rolled back; this container is the release that failed");
        const store = new BunSqlite.Database(database, { readonly: true });
        const marker = store
          .query("SELECT name FROM sqlite_master WHERE name = 'lab_v5_marker'")
          .all();
        store.close();
        assert.deepStrictEqual(marker, [], "the store is the one from before v5");
        yield* containers.start(previous.id);
        yield* ready;
        const own = yield* fs.readFileString(`${data}/log/alloco.log`);
        const boots = own
          .split("\n")
          .filter((line) => line.includes('"message":"node.boot"') && line.includes(versionOf(5)));
        assert.lengthOf(boots, 1, "v5 used the store only while it was checked");
      }),
  );

  it.effect.each([
    { cut: "Starting", to: 2, ends: "done" },
    { cut: "Clearing", to: 2, ends: "done" },
    { cut: "AwaitingPrevious", to: 3, ends: "rolled_back" },
  ] as const)(
    "leaves an update of the machine that was cut in $cut to the alloco of v2026.12.14, which ends it $ends",
    ({ cut, to, ends }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const containers = yield* SelfContainers.SelfContainers;
        const host = yield* Host.Host;
        const before = yield* releasedBefore;
        const [v1, target] = yield* Effect.all([buildNode(1), buildNode(to)], {
          concurrency: "unbounded",
        });
        const { launch, data, settingsFile, layout } = yield* launchOf(NAME, PORT, "updater");
        yield* HostBinary.place(layout.binDir, v1);
        const first = yield* containers.create(nodeSpec(launch, { id: v1, digest: undefined }));
        yield* containers.start(first);
        yield* answering(versionOf(1));

        const stateNow = fs.readFileString(`${data}/update.json`).pipe(
          Effect.flatMap(decodeRecorded),
          Effect.map(({ machine }) => machine.state._tag),
        );
        // The updater ends as its process would, once the record of `cut` is on disk and before
        // anything is done in that state.
        const cutting = Host.Host.of({
          ...host,
          writeFileAt: (root, relPath, content, options) =>
            Effect.tap(host.writeFileAt(root, relPath, content, options), () =>
              relPath === "update.receipt"
                ? Effect.flatMap(Effect.orDie(stateNow), (now) =>
                    now === cut ? Effect.interrupt : Effect.void,
                  )
                : Effect.void,
            ),
        });
        const machine = TestUpdater.runBy("the machine");
        const exit = yield* machine({
          dataDir: data,
          updateId: "lab-cut",
          target: { image: target, version: versionOf(to), digest: target },
          settingsFile,
          deadlineSeconds: 30,
          settleSeconds: SETTLE_SECONDS,
          container: NAME,
        }).pipe(Effect.provideService(Host.Host, cutting), Effect.exit);
        assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause), String(exit));
        const left = yield* stateNow;
        assert.strictEqual(left, cut);

        const old = (command: string) =>
          Lab.hostRun(before, ["update", command, "--data-dir", data]);
        const status = yield* old("status");
        assert.strictEqual(status.code, 0, status.output);
        // An update that it rolled back is a failure of its command.
        const resumed = yield* old("resume");
        assert.strictEqual(resumed.code, ends === "done" ? 0 : 1, resumed.output);
        if (ends === "rolled_back") assert.include(resumed.output, "update lab-cut rolled back");
        yield* answering(versionOf(ends === "done" ? to : 1));

        // The machine takes the record that release wrote of the end.
        const record = yield* machine({ dataDir: data, settingsFile, container: NAME });
        assert.deepStrictEqual([record.updateId, record.stage], ["lab-cut", ends]);
        const isHeld = yield* UpdateRecord.unsettled(data);
        assert.isFalse(isHeld);
        yield* Lab.noLockOrderViolations;
      }),
  );

  it.effect.each([
    { cut: "Clearing", to: 2, ends: "done" },
    { cut: "RolledBack", to: 3, ends: "rolled_back" },
  ] as const)(
    "ends $ends after v2026.12.14 cleared an unconfirmed $cut and the power went",
    ({ cut, to, ends }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const containers = yield* SelfContainers.SelfContainers;
        const host = yield* Host.Host;
        const before = yield* releasedBefore;
        const [v1, target] = yield* Effect.all([buildNode(1), buildNode(to)], {
          concurrency: "unbounded",
        });
        const { launch, data, settingsFile, layout } = yield* launchOf(NAME, PORT, "updater");
        yield* HostBinary.place(layout.binDir, v1);
        // The host has the released `alloco`, which the rollback puts back.
        yield* fs.copyFile(before, layout.binary);
        const first = yield* containers.create(nodeSpec(launch, { id: v1, digest: undefined }));
        yield* containers.start(first);
        yield* answering(versionOf(1));

        const file = `${data}/update.json`;
        let synced = "";
        const cutting = Host.Host.of({
          ...host,
          writeFileAt: Effect.fnUntraced(function* (root, relPath, content, options) {
            const old =
              relPath === "update.json"
                ? yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))
                : "";
            yield* host.writeFileAt(root, relPath, content, options);
            if (relPath !== "update.json") return;
            if (!new TextDecoder().decode(content).includes(`"_tag":"${cut}"`)) return;
            synced = old;
            return yield* Effect.interrupt;
          }),
        });
        const machine = TestUpdater.runBy("the machine");
        const exit = yield* machine({
          dataDir: data,
          updateId: "lab-unconfirmed",
          target: { image: target, version: versionOf(to), digest: target },
          settingsFile,
          deadlineSeconds: 30,
          settleSeconds: SETTLE_SECONDS,
          container: NAME,
        }).pipe(Effect.provideService(Host.Host, cutting), Effect.exit);
        assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause), String(exit));

        const cli = ends === "done" ? before : layout.binary;
        const cleared = yield* Lab.hostRun(cli, ["update", "resume", "--data-dir", data]);
        assert.strictEqual(cleared.code, ends === "done" ? 0 : 1, cleared.output);
        const isKept = yield* fs.exists(`${layout.binDir}/alloco.before-update`);
        assert.isFalse(isKept, "the released alloco removed the copy");
        const database = `${data}/alloco.db`;
        const store = new BunSqlite.Database(database);
        store.run("CREATE TABLE lab_change (note TEXT)");
        store.close();

        // The power goes: the end was never on disk.
        yield* fs.writeFileString(file, synced);
        if (ends === "done") {
          // The same command again, as after a reboot. That release would roll back a `running` one.
          const again = yield* Lab.hostRun(cli, ["update", "resume", "--data-dir", data]);
          assert.notStrictEqual(again.code, 0);
          assert.include(again.output, "is unreadable");
          yield* answering(versionOf(to));
        }
        const record = yield* machine({ dataDir: data, settingsFile, container: NAME });
        assert.deepStrictEqual([record.updateId, record.stage], ["lab-unconfirmed", ends]);
        yield* answering(versionOf(ends === "done" ? to : 1));
        const left = new BunSqlite.Database(database, { readonly: true });
        const kept = left.query("SELECT name FROM sqlite_master WHERE name = 'lab_change'").all();
        left.close();
        assert.lengthOf(kept, 1, "what changed after the end is still there");
        yield* Lab.noLockOrderViolations;
      }),
  );
});
