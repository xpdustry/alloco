import * as BunSqlite from "bun:sqlite";

import * as SelfContainers from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import * as Host from "@alloco/runtime/host/Host.ts";
import * as HostBinary from "@alloco/server/system/HostBinary.ts";
import { nodeSpec, UPDATE_LABEL } from "@alloco/server/system/Launch.ts";
import { probeReady } from "@alloco/server/system/UpdateParts.ts";
import * as Updater from "@alloco/server/system/Updater.ts";
import * as UpdateRecord from "@alloco/server/system/UpdateRecord.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import * as Lab from "./Lab.ts";
import * as UpdaterLab from "./UpdaterLab.ts";

const LATE_NAME = "alloco-lab-late";
const LATE_PORT = 4191;

layer(UpdaterLab.platform, { excludeTestServices: true })("Lab 4: restarting releases", (it) => {
  it.effect("rolls back though the release that failed starts again at each step", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const host = yield* Host.Host;
      const containers = yield* SelfContainers.SelfContainers;
      const [v1, v5] = yield* Effect.all([UpdaterLab.buildNode(1), UpdaterLab.buildNode(5)], {
        concurrency: "unbounded",
      });
      const { launch, data, layout } = yield* UpdaterLab.launchOf(LATE_NAME, LATE_PORT, "late");
      yield* HostBinary.place(layout.binDir, v1);
      const first = yield* containers.create(nodeSpec(launch, { id: v1, digest: undefined }));
      yield* containers.start(first);
      const ready = UpdaterLab.readyAt(LATE_PORT, LATE_NAME, UpdaterLab.versionOf(1));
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
      const ended = Lab.until(
        Effect.flatMap(containers.inspect(late), Effect.fromOption),
        ({ running }) => !running,
      );
      const storeLock = `${data}/store.lock`;
      /** Starts the late process and waits until it has the store locked. */
      const startAgain = Effect.gen(function* () {
        yield* ended;
        yield* containers.start(late);
        yield* Lab.eventually(Effect.flip(Effect.scoped(host.acquireStoreLock(storeLock))), {
          every: "20 millis",
        });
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
        Updater.run({
          dataDir: data,
          updateId,
          target: { image: v5, version: UpdaterLab.versionOf(5), digest: v5 },
          version: UpdaterLab.versionOf(1),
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
      yield* Lab.until(
        probeReady(`http://127.0.0.1:${LATE_PORT}`),
        Option.exists((report) => report.version === UpdaterLab.versionOf(5)),
      );
      const writes = new BunSqlite.Database(database);
      writes.run("CREATE TABLE lab_v5_marker (note TEXT)");
      writes.close();

      const record = yield* Fiber.join(rolledBack);
      assert.strictEqual(record.stage, "rolled_back", record.failure ?? "");
      assert.deepStrictEqual(steps, ["stopped", "restore", "previous node starts"]);
      yield* ready;
      const previous = yield* UpdaterLab.nodeNamed(LATE_NAME);
      assert.strictEqual(previous.labels[UPDATE_LABEL], previousTicket);

      // Once more with nothing in its way but the record: the previous node is down.
      yield* containers.stop(previous.id, { timeoutSeconds: 10 });
      yield* startAgain;
      const failed = yield* ended;
      const left = yield* UpdaterLab.mine("late");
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
        .filter(
          (line) =>
            line.includes('"message":"node.boot"') && line.includes(UpdaterLab.versionOf(5)),
        );
      assert.lengthOf(boots, 1, "v5 used the store only while it was checked");
    }),
  );
});
