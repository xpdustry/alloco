/**
 * `SelfContainers` against the real engine, then the updater swapping real `Boot.ts` containers:
 * v1 → v2 to `done`, and v2 → a v3 that migrates and never answers to `rolled_back`. Then what the
 * update state machine promises under fire: a node `docker kill`ed stays down until started, an
 * updater process killed mid-update is finished by the next run, a candidate killed mid-check
 * and one whose old container was pruned both roll back to a previous node made again, and a
 * candidate that serves but cannot reach Docker is never taken. The builds are this checkout,
 * bound read-only, each told its version by a load hook baked into its image: only the version
 * constant differs, except v3 (migrates, then exits) and v4 (no engine socket).
 */
import * as NodeSqlite from "node:sqlite";

import { FileMode } from "@alloco/contract";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as SelfContainersLayer from "#engine/SelfContainers.ts";
import { ImageId, SelfContainers } from "#engine/SelfContainers.ts";
import * as Host from "#host/Host.ts";
import { FAILED_NAME, OLD_NAME, probeReady, UPDATE_LABEL } from "#system/UpdateParts.ts";
import * as Updater from "#system/Updater.ts";
import * as UpdateRecord from "#system/UpdateRecord.ts";

import * as Lab from "./Lab.ts";

const PORT = 4186;
const NAME = "alloco-lab-node";
const isImageId = Schema.is(ImageId);
const decodeImageId = Schema.decodeUnknownEffect(ImageId);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const platform = Layer.unwrap(
  Effect.map(Lab.settings, ({ socket }) =>
    Layer.mergeAll(
      Host.layer(),
      SelfContainersLayer.layer({ socketPath: socket }),
      Lab.logged,
      NodeServices.layer,
      NodeHttpClient.layerNodeHttp,
    ),
  ),
);

/** Node replaces `VERSION` in `@alloco/contract`'s version module with this build's own. */
const VERSION_HOOK = `import { registerHooks } from "node:module";
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!url.endsWith("/packages/contract/src/Version.ts")) return loaded;
    const text = typeof loaded.source === "string" ? loaded.source : Buffer.from(loaded.source).toString("utf8");
    const source = text.replace(
      /^export const VERSION = ".*";$/m,
      "export const VERSION = " + JSON.stringify(process.env.ALLOCO_LAB_VERSION) + ";",
    );
    return { ...loaded, source };
  },
});`;

/** v3's migration: a table a rollback must take away with the store it restores. v3 then exits. */
const MIGRATION = `import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("/data/alloco.db");
db.exec("CREATE TABLE IF NOT EXISTS lab_v3_marker (note TEXT)");
db.close();`;

const BOOT = "node --import /lab/version.mjs packages/server/src/app/Boot.ts";

/** Shorter than the 15 s production default; these tests verify settle watching, not its duration. */
const SETTLE_SECONDS = 2;

/**
 * `alloco-lab/v<minor>`, running the bound checkout; v3 migrates, then exits without serving, and
 * v4 serves with an engine socket that is not there: alive, never ready.
 */
const buildNode = Effect.fn("buildNode")(function* (minor: number) {
  const { nodeImage } = yield* Lab.settings;
  // Pulled first: BuildKit takes a reference, never a bare image id.
  yield* Lab.imageId(nodeImage);
  const entry =
    minor === 3
      ? "node /lab/migrate.mjs && exit 1"
      : minor === 4
        ? `ALLOCO_DOCKER_SOCKET=/nowhere/docker.sock exec ${BOOT}`
        : `exec ${BOOT}`;
  const dockerfile = [
    `FROM ${nodeImage}`,
    `ENV ALLOCO_LAB_VERSION=0.0.${minor}`,
    "WORKDIR /app",
    `COPY <<'HOOK' /lab/version.mjs\n${VERSION_HOOK}\nHOOK`,
    `COPY <<'MIGRATION' /lab/migrate.mjs\n${MIGRATION}\nMIGRATION`,
    `ENTRYPOINT ["sh", "-c", "${entry}"]`,
  ].join("\n");
  return yield* Effect.flatMap(Lab.build(`alloco-lab/v${minor}`, dockerfile), decodeImageId);
});

class NotYet extends Schema.TaggedError<NotYet>()("NotYet", { detail: Schema.String }) {}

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
    // Why it never answered is in the node's own log.
    Effect.tapError((error) =>
      Effect.flatMap(Lab.dockerRun(["logs", "--tail", "40", name]), (logs) =>
        Effect.logError(
          `${name} never answered ready as ${version} (${error.message})`,
          logs.output,
        ),
      ),
    ),
  );

const answering = (version: string) => readyAt(PORT, NAME, version);

/** Marks every container this lab makes, whatever the updater renames it to. */
const NODES = { key: "alloco-lab", value: "updater" } as const;
const NODES_LABEL = `${NODES.key}=${NODES.value}`;
/** The second test's node, apart from the first's. */
const FIRE = { key: "alloco-lab", value: "updater-fire" } as const;
const FIRE_LABEL = `${FIRE.key}=${FIRE.value}`;
const FIRE_NAME = "alloco-lab-fire";
const FIRE_PORT = 4187;

layer(platform, { excludeTestServices: true })("Lab 4: updater and recovery", (it) => {
  it.effect("drives alloco's own containers through the engine API", () =>
    Effect.gen(function* () {
      const containers = yield* SelfContainers;
      const noContainer = yield* containers.inspect("alloco-lab-absent");
      const noImage = yield* containers.inspectImage("alloco-lab/absent:none");
      assert.isTrue(Option.isNone(noContainer) && Option.isNone(noImage));
      const { caddyImage } = yield* Lab.settings;
      yield* Lab.imageId(caddyImage);
      const image = yield* Effect.flatMap(containers.inspectImage(caddyImage), Effect.fromOption);
      assert.isTrue(isImageId(image.id));

      const name = "alloco-lab-self";
      // By label: the container is renamed on the way, and a failure may leave it either way.
      yield* Effect.addFinalizer(() => Effect.ignore(Lab.removeLabelled("alloco-lab=self")));
      const id = yield* containers.create({
        name,
        image: image.id,
        // Caddy exits at once when its admin socket's folder is missing: on its own loopback it
        // runs until stopped, so the test never races its exit.
        env: { LAB: "real", CADDY_ADMIN: "localhost:2019" },
        binds: [],
        networkMode: "none",
        labels: { "alloco-lab": "self" },
        restartPolicy: "no",
      });
      const made = yield* Effect.flatMap(containers.inspect(id), Effect.fromOption);
      assert.deepStrictEqual([made.name, made.restartPolicy, made.running], [name, "no", false]);
      const raw = yield* Lab.inspect(id);
      assert.strictEqual(raw.Image, image.id);
      assert.strictEqual(raw.HostConfig.NetworkMode, "none");
      assert.include(raw.Config.Env, "LAB=real");

      // Starting a running container and stopping a stopped one answer 304: both no-ops.
      yield* containers.start(id);
      yield* containers.start(id);
      const started = yield* Lab.inspect(id);
      assert.isTrue(started.State.Running);
      yield* containers.stop(id, { timeoutSeconds: 1 });
      yield* containers.stop(id, { timeoutSeconds: 1 });
      const stopped = yield* Lab.inspect(id);
      assert.isFalse(stopped.State.Running);
      yield* containers.rename(id, `${name}-renamed`);
      yield* containers.setRestartPolicy(id, "always");
      const renamed = yield* Effect.flatMap(
        containers.inspect(`${name}-renamed`),
        Effect.fromOption,
      );
      assert.deepStrictEqual([renamed.id, renamed.restartPolicy], [id, "always"]);
      yield* containers.remove(id);
      const removed = yield* containers.inspect(id);
      assert.isTrue(Option.isNone(removed));
    }),
  );

  it.effect("updates to done and rolls a broken build back", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const containers = yield* SelfContainers;
      const { socket } = yield* Lab.settings;
      const worker = yield* Lab.workerImage;
      const [v1, v2, v3] = yield* Effect.all([buildNode(1), buildNode(2), buildNode(3)], {
        concurrency: "unbounded",
      });
      const data = yield* Lab.scratch("update-");
      const checkout = path.resolve(import.meta.dirname, "../../../../..");
      const binds = [`${data}:/data`, `${socket}:/var/run/docker.sock`, `${checkout}:/app:ro`];
      const env = {
        ALLOCO_DATA_DIR: "/data",
        ALLOCO_PORT: String(PORT),
        ALLOCO_IMAGE: worker,
        ALLOCO_VOLUMES_DIR: "/data/volumes",
        ALLOCO_MANAGED_DIR: "/data/managed",
        ALLOCO_BACKUPS_DIR: "/data/backups",
      };
      const settingsFile = path.join(data, "launch.json");
      const launch = {
        name: NAME,
        env,
        binds,
        networkMode: "host",
        labels: { [NODES.key]: NODES.value },
      };
      const launchJson = yield* Lab.encodeJson(launch);
      yield* fs.writeFileString(settingsFile, launchJson, {
        mode: FileMode.of({ owner: { r: true, w: true } }),
      });
      // Every node container carries the label: the updater copies it from the launch settings.
      yield* Effect.addFinalizer(() => Effect.ignore(Lab.removeLabelled(NODES_LABEL)));
      const logs = yield* Lab.containerLogs(NODES_LABEL);

      // v1, started by hand: no digest of its own, as a node from before any update.
      const first = yield* containers.create({ ...launch, image: v1, restartPolicy: "always" });
      yield* containers.start(first);
      yield* logs.follow(first, v1);
      const v1Report = yield* answering("0.0.1");
      assert.strictEqual(v1Report.buildId, "0.0.1");

      const done = yield* Updater.run({
        dataDir: data,
        updateId: "lab-v1-v2",
        // Only the builder: a gateway image would make these nodes bind 80 and 443.
        target: { image: v2, version: "0.0.2", digest: v2, builderImage: worker },
        settingsFile,
        deadlineSeconds: 60,
        settleSeconds: SETTLE_SECONDS,
        container: NAME,
      });
      assert.strictEqual(done.stage, "done");
      const released = yield* fs.readFileString(settingsFile);
      assert.include(released, `"ALLOCO_BUILDER_IMAGE":"${worker}"`);
      const v2Report = yield* answering("0.0.2");
      assert.strictEqual(v2Report.buildId, v2);
      const swapped = yield* Lab.inspect(NAME);
      assert.strictEqual(swapped.Image, v2);
      assert.strictEqual(swapped.HostConfig.RestartPolicy.Name, "always");
      assert.include(swapped.Config.Env, "ALLOCO_UPDATE_ID=lab-v1-v2");
      const v2Node = yield* Effect.flatMap(containers.inspect(NAME), Effect.fromOption);
      const old = yield* Lab.dockerRun(["inspect", OLD_NAME]);
      assert.notStrictEqual(old.code, 0, "the old container is gone");

      // With the update done, the boot guard lets the new node boot again.
      yield* Lab.docker(["restart", NAME]);
      yield* answering("0.0.2");

      const rolledBack = yield* Updater.run({
        dataDir: data,
        updateId: "lab-v2-v3",
        target: { image: v3, version: "0.0.3", digest: v3, builderImage: v1 },
        settingsFile,
        deadlineSeconds: 10,
        container: NAME,
      });
      // v3 ran its migration and exited: only then did it reach the store.
      assert.strictEqual(rolledBack.stage, "rolled_back", rolledBack.failure ?? "");
      assert.include(rolledBack.failure, "0.0.3 failed to start");
      // It exited, so the check failed at once, and the candidate stays, stopped, for its log.
      assert.include(rolledBack.failure, "during startup");
      assert.include(rolledBack.failure, `docker logs ${FAILED_NAME}`);
      const failed = yield* Lab.inspect(FAILED_NAME);
      assert.strictEqual(failed.Image, v3);
      assert.strictEqual(failed.HostConfig.RestartPolicy.Name, "no");
      assert.include(failed.Config.Env, `ALLOCO_BUILDER_IMAGE=${v1}`);
      // The rollback put back the launch settings v2 ran with, its builder image too.
      const putBack = yield* fs.readFileString(settingsFile);
      assert.strictEqual(putBack, released);
      yield* answering("0.0.2");
      const restored = yield* Lab.inspect(NAME);
      assert.strictEqual(restored.Image, v2);
      // The previous version runs in a container made again, never the one the update stopped.
      const restoredNode = yield* Effect.flatMap(containers.inspect(NAME), Effect.fromOption);
      assert.notStrictEqual(restoredNode.id, v2Node.id);
      assert.strictEqual(restoredNode.labels[UPDATE_LABEL], "lab-v2-v3.previous");
      assert.strictEqual(restored.HostConfig.RestartPolicy.Name, "always");
      yield* Lab.docker(["stop", NAME]);
      const database = path.join(data, "alloco.db");
      const store = new NodeSqlite.DatabaseSync(database, { readOnly: true });
      const marker = store
        .prepare("SELECT name FROM sqlite_master WHERE name = 'lab_v3_marker'")
        .all();
      store.close();
      assert.deepStrictEqual(marker, [], "the rollback restored the store from before v3");

      // v1, the v2 the first update made and the v2 the rollback made again booted and were read
      // whole; the v3 the second update made and removed again only migrated. All of them are
      // stopped or gone by now.
      const nodes = yield* logs.settled;
      const byImage = (image: string) => [...nodes].filter(([, node]) => node.image === image);
      const [v1Node, v2Nodes, v3Node] = [byImage(v1), byImage(v2), byImage(v3)];
      assert.deepStrictEqual(
        [v1Node.map(([id]) => id), v2Nodes.map(([id]) => id), v3Node.length],
        [[first], [v2Node.id, restoredNode.id], 1],
        "one container per build and role, each followed",
      );
      for (const [container, node] of [...v1Node, ...v2Nodes]) {
        assert.include(node.text, '"message":"node.boot"', `${container} booted`);
      }
      for (const [container, node] of nodes) {
        assert.notInclude(node.text, Lab.LOCK_ORDER_VIOLATION, container);
      }
      yield* Lab.noLockOrderViolations;
    }),
  );

  it.effect(
    "ends on a ready node or the previous one, ready again, whatever is killed or pruned",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const containers = yield* SelfContainers;
        const { socket } = yield* Lab.settings;
        const worker = yield* Lab.workerImage;
        const [v1, v2, v3, v4] = yield* Effect.all(
          [buildNode(1), buildNode(2), buildNode(3), buildNode(4)],
          { concurrency: "unbounded" },
        );
        const data = yield* Lab.scratch("fire-");
        const checkout = path.resolve(import.meta.dirname, "../../../../..");
        const label = { [FIRE.key]: FIRE.value };
        const launch = {
          name: FIRE_NAME,
          env: {
            ALLOCO_DATA_DIR: "/data",
            ALLOCO_PORT: String(FIRE_PORT),
            ALLOCO_IMAGE: worker,
            ALLOCO_VOLUMES_DIR: "/data/volumes",
            ALLOCO_MANAGED_DIR: "/data/managed",
            ALLOCO_BACKUPS_DIR: "/data/backups",
          },
          binds: [`${data}:/data`, `${socket}:/var/run/docker.sock`, `${checkout}:/app:ro`],
          networkMode: "host",
          labels: label,
        };
        const settingsFile = path.join(data, "launch.json");
        const launchJson = yield* Lab.encodeJson(launch);
        yield* fs.writeFileString(settingsFile, launchJson, {
          mode: FileMode.of({ owner: { r: true, w: true } }),
        });
        yield* Effect.addFinalizer(() => Effect.ignore(Lab.removeLabelled(FIRE_LABEL)));
        const ready = (version: string) => readyAt(FIRE_PORT, FIRE_NAME, version);
        const update = (
          updateId: string,
          image: string,
          version: string,
          settleSeconds = SETTLE_SECONDS,
        ) =>
          Updater.run({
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
          const running = yield* Lab.docker(["ps", "--quiet", "--filter", `label=${FIRE_LABEL}`]);
          assert.isAtMost(running.split("\n").filter((id) => id !== "").length, 1, running);
        });
        const ticketAtName = Effect.map(containers.inspect(FIRE_NAME), (found) =>
          Option.getOrUndefined(Option.map(found, (node) => node.labels[UPDATE_LABEL])),
        );

        const first = yield* containers.create({ ...launch, image: v1, restartPolicy: "always" });
        yield* containers.start(first);
        yield* ready("0.0.1");
        // alloco's own containers log within bounds, as Node Health says.
        const logConfig = yield* Lab.docker([
          "inspect",
          "--format",
          "{{json .HostConfig.LogConfig}}",
          FIRE_NAME,
        ]);
        const logs = yield* decodeJson(logConfig);
        assert.deepStrictEqual(logs, {
          Type: "json-file",
          Config: { "max-file": "3", "max-size": "10m" },
        });

        // A node killed by hand stays down: Docker takes a kill it was asked for as a stop. The
        // updater says so instead of updating nothing, and `docker start` brings it back.
        yield* Lab.docker(["kill", "--signal", "KILL", FIRE_NAME]);
        const killed = yield* Lab.inspect(FIRE_NAME);
        assert.isFalse(killed.State.Running);
        const refused = yield* Effect.flip(update("fire-stopped", v2, "0.0.2"));
        assert.include(refused.message, `docker start ${FIRE_NAME}`);
        yield* Lab.docker(["start", FIRE_NAME]);
        yield* ready("0.0.1");

        // The updater's own process killed once the candidate exists: the next run finishes it.
        const updater = "alloco-lab-fire-updater";
        yield* Effect.addFinalizer(() => Effect.ignore(Lab.dockerRun(["rm", "--force", updater])));
        yield* Lab.docker([
          "run",
          "--detach",
          "--name",
          updater,
          "--network",
          "host",
          "--volume",
          `${data}:/data`,
          "--volume",
          `${socket}:/var/run/docker.sock`,
          "--volume",
          `${checkout}:/app:ro`,
          "--entrypoint",
          "node",
          v2,
          "/app/packages/server/src/cli/system/main.ts",
          "update",
          "run",
          "--data-dir",
          "/data",
          "--settings-file",
          "/data/launch.json",
          "--container",
          FIRE_NAME,
          "--update-id",
          "fire-killed-updater",
          "--target-image",
          v2,
          "--target-version",
          "0.0.2",
          "--target-digest",
          v2,
        ]);
        yield* Lab.eventually(
          Effect.gen(function* () {
            const record = yield* recorded;
            const ticket = yield* ticketAtName;
            if (record.backup !== null && ticket === "fire-killed-updater") return;
            return yield* NotYet.make({ detail: `${record.stage}, ${String(ticket)} at the name` });
          }),
        );
        yield* Lab.docker(["kill", "--signal", "KILL", updater]);
        yield* fenced;
        const left = yield* recorded;
        assert.strictEqual(left.stage, "running");
        // The interrupted update recorded /data/launch.json inside the updater.
        // Resume from a fresh process with those same mounts, as the recovery command does.
        yield* Lab.docker([
          "run",
          "--rm",
          "--network",
          "host",
          "--volumes-from",
          updater,
          "--entrypoint",
          "node",
          v2,
          "/app/packages/server/src/cli/system/main.ts",
          "update",
          "resume",
          "--data-dir",
          "/data",
        ]);
        const finished = yield* recorded;
        assert.strictEqual(finished.updateId, left.updateId);
        assert.strictEqual(finished.stage, "done", finished.failure ?? "");
        yield* ready("0.0.2");
        yield* fenced;

        // The candidate killed while it is checked: the update rolls back to v2, made again.
        const candidateKilled = yield* Effect.forkChild(
          update("fire-killed-candidate", v1, "0.0.1", 60),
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
        yield* Lab.docker(["kill", "--signal", "KILL", FIRE_NAME]);
        const afterKill = yield* Fiber.join(candidateKilled);
        assert.strictEqual(afterKill.stage, "rolled_back");
        yield* ready("0.0.2");
        const revived = yield* Lab.inspect(FIRE_NAME);
        assert.strictEqual(revived.Image, v2);
        assert.include(
          revived.Config.Env,
          `ALLOCO_UPDATE_ID=${UpdateRecord.ticketOf("fire-killed-candidate", "previous")}`,
        );
        yield* fenced;

        // The old container pruned mid-update, then the candidate fails: v2 is made again anyway.
        const pruned = yield* Effect.forkChild(update("fire-pruned", v3, "0.0.3"));
        yield* Lab.eventually(
          Effect.gen(function* () {
            const record = yield* recorded;
            const aside = yield* containers.inspect(OLD_NAME);
            if (
              record.updateId === "fire-pruned" &&
              record.backup !== null &&
              Option.isSome(aside)
            ) {
              return;
            }
            return yield* NotYet.make({ detail: `${record.updateId} ${record.stage}` });
          }),
        );
        yield* Lab.docker(["rm", "--force", OLD_NAME]);
        const afterPrune = yield* Fiber.join(pruned);
        assert.strictEqual(afterPrune.stage, "rolled_back");
        assert.include(afterPrune.failure, "0.0.3 failed to start");
        yield* ready("0.0.2");
        yield* fenced;

        // A candidate that answers its liveness but cannot reach Docker is never taken.
        const blind = yield* update("fire-no-engine", v4, "0.0.4");
        assert.strictEqual(blind.stage, "rolled_back");
        assert.include(blind.failure, "engine:");
        yield* ready("0.0.2");
        const status = yield* recorded;
        assert.strictEqual(status.stage, "rolled_back");
        yield* fenced;
        yield* Lab.noLockOrderViolations;
      }),
  );
});
