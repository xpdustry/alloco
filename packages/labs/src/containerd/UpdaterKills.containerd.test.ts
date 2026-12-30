import * as SelfContainers from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import * as HostBinary from "@alloco/server/system/HostBinary.ts";
import { nodeSpec, UPDATE_LABEL } from "@alloco/server/system/Launch.ts";
import { probeReady } from "@alloco/server/system/UpdateParts.ts";
import * as Updater from "@alloco/server/system/Updater.ts";
import * as UpdateRecord from "@alloco/server/system/UpdateRecord.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import * as Lab from "./Lab.ts";
import * as UpdaterLab from "./UpdaterLab.ts";

const FIRE_NAME = "alloco-lab-fire";
const FIRE_PORT = 4187;

layer(UpdaterLab.platform, { excludeTestServices: true })("Lab 4: killed updates", (it) => {
  it.effect(
    "ends on a ready node or the previous one, ready again, whatever is killed or pruned",
    () =>
      Effect.gen(function* () {
        const containers = yield* SelfContainers.SelfContainers;
        const [v1, v2, v4, v6] = yield* Effect.all(
          [
            UpdaterLab.buildNode(1),
            UpdaterLab.buildNode(2),
            UpdaterLab.buildNode(4),
            UpdaterLab.buildNode(6),
          ],
          { concurrency: "unbounded" },
        );
        const { launch, data, layout } = yield* UpdaterLab.launchOf(FIRE_NAME, FIRE_PORT, "fire");
        yield* HostBinary.place(layout.binDir, v1);
        const ready = (version: string) => UpdaterLab.readyAt(FIRE_PORT, FIRE_NAME, version);
        /** The release that the node runs, whose alloco updates it. */
        let own = UpdaterLab.versionOf(1);
        const update = (
          updateId: string,
          image: string,
          version: string,
          settleSeconds = UpdaterLab.SETTLE_SECONDS,
        ) =>
          Updater.run({
            dataDir: data,
            updateId,
            target: { image, version, digest: image },
            version: own,
            deadlineSeconds: 30,
            settleSeconds,
            container: FIRE_NAME,
          });
        const recorded = Effect.flatMap(UpdateRecord.read(data), Effect.fromOption);
        /** At most one node of this lab runs, whatever the instant. */
        const fenced = Effect.gen(function* () {
          const nodes = yield* UpdaterLab.mine("fire");
          const running = Arr.filter(nodes, (node) => node.running);
          assert.isAtMost(running.length, 1);
        });
        const ticketAtName = Effect.map(containers.inspect(FIRE_NAME), (found) =>
          Option.getOrUndefined(Option.map(found, (node) => node.labels[UPDATE_LABEL])),
        );

        const first = yield* containers.create(nodeSpec(launch, { id: v1, digest: undefined }));
        yield* containers.start(first);
        yield* ready(UpdaterLab.versionOf(1));

        yield* Lab.kill(first);
        yield* ready(UpdaterLab.versionOf(1));
        // A node stopped by hand stays down, and the updater says so instead of updating nothing.
        yield* containers.stop(first, { timeoutSeconds: 10 });
        const refused = yield* Effect.flip(update("fire-stopped", v2, UpdaterLab.versionOf(2)));
        assert.include(refused.message, `alloco node start ${FIRE_NAME}`);
        yield* containers.start(first);
        yield* ready(UpdaterLab.versionOf(1));

        // The updater's own process killed once the candidate exists: a resume goes back.
        const updater = "alloco-lab-fire-updater";
        yield* Effect.addFinalizer(() => Effect.ignore(Lab.removeByHand(updater)));
        const ownName = yield* Lab.imageName(v1);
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
            ownName,
            name,
            "alloco",
            ...args,
          ]);
        yield* tool(
          updater,
          ["--detach", "--null-io"],
          ["node", "restart", FIRE_NAME, "--data-dir", data, "--update-id", "fire-killed-updater"],
        );
        yield* Lab.until(
          Effect.all([recorded, ticketAtName], { concurrency: 1 }),
          ([record, ticket]) => record.next === "back" && ticket === "fire-killed-updater",
        );
        yield* Lab.kill(updater);
        yield* fenced;
        const left = yield* recorded;
        assert.strictEqual(left.stage, "running");
        const resumed = yield* Lab.hostRun(layout.binary, ["update", "resume"]);
        assert.strictEqual(resumed.code, 1, resumed.output);
        const finished = yield* recorded;
        assert.strictEqual(finished.updateId, left.updateId);
        assert.strictEqual(finished.stage, "rolled_back");
        yield* ready(UpdaterLab.versionOf(1));
        yield* fenced;
        const updated = yield* update("fire-v2", v2, UpdaterLab.versionOf(2));
        assert.strictEqual(updated.stage, "done", updated.failure ?? "");
        yield* UpdaterLab.hostRuns(layout.binary, UpdaterLab.versionOf(2));
        yield* ready(UpdaterLab.versionOf(2));
        yield* fenced;

        own = UpdaterLab.versionOf(2);
        // The candidate killed while it is checked: the update rolls back to v2.
        const candidateKilled = yield* Effect.forkChild(
          update("fire-killed-candidate", v6, UpdaterLab.versionOf(6), 60),
        );
        yield* Lab.until(
          Effect.all([ticketAtName, probeReady(`http://127.0.0.1:${FIRE_PORT}`)], {
            concurrency: 1,
          }),
          ([ticket, report]) =>
            ticket === "fire-killed-candidate" && Option.exists(report, (found) => found.ready),
        );
        yield* Lab.kill((yield* UpdaterLab.nodeNamed(FIRE_NAME)).id);
        const afterKill = yield* Fiber.join(candidateKilled);
        assert.strictEqual(afterKill.stage, "rolled_back");
        yield* ready(UpdaterLab.versionOf(2));
        const revived = yield* UpdaterLab.nodeNamed(FIRE_NAME);
        assert.strictEqual(revived.imageId, v2);
        assert.strictEqual(
          revived.env["ALLOCO_UPDATE_ID"],
          UpdateRecord.ticketOf("fire-killed-candidate", "previous"),
        );
        yield* fenced;

        // A candidate that answers its liveness but cannot reach containerd is never taken.
        const blind = yield* update("fire-no-engine", v4, UpdaterLab.versionOf(4));
        assert.strictEqual(blind.stage, "rolled_back");
        assert.include(blind.failure, "engine:");
        yield* ready(UpdaterLab.versionOf(2));
        const status = yield* recorded;
        assert.strictEqual(status.stage, "rolled_back");
        yield* UpdaterLab.hostRuns(layout.binary, UpdaterLab.versionOf(2));
        yield* fenced;
        yield* Lab.noLockOrderViolations;
      }),
  );
});
