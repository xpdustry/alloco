/**
 * Node › Health says when the engine would leave alloco down after the next crash or reboot, and when
 * the last update rolled back, each with what to type.
 */
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as TestStore from "#store/TestStore.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import { NodeSelf } from "./NodeContainer.ts";
import { NodeProbe } from "./NodeProbe.ts";
import { SECCOMP_GUARD_OK_LINE } from "./SeccompGuard.ts";

const done = {
  updateId: "u-test",
  updatedAt: Date.UTC(2026, 11, 4, 5, 0, 0),
  kind: "update",
  stage: "done",
  next: "none",
  to: { version: "0.0.1" },
  failure: null,
} as const;

const checked = (self: typeof NodeSelf.Service | undefined) =>
  TestLifecycle.world(
    () =>
      Effect.gen(function* () {
        const probe = yield* NodeProbe;
        const report = yield* probe.runSystem;
        const byId = (id: string) =>
          Option.getOrUndefined(Arr.findFirst(report.checks, (check) => check.id === id));
        return { restart: byId("node-restart-policy"), update: byId("last-update") };
      }).pipe(self === undefined ? (effect) => effect : Effect.provideService(NodeSelf, self)),
    {
      probes: true,
      helpers: () => Effect.succeed({ exitCode: 0, logs: `${SECCOMP_GUARD_OK_LINE}\n` }),
    },
  );

layer(TestStore.platform, { buildPerTest: true })("the node's own container", (it) => {
  describe("Node Health", () => {
    it.effect(
      "names a restart policy that leaves Alloco down, with the command that fixes it",
      () =>
        Effect.gen(function* () {
          const { restart, update } = yield* checked({
            container: Effect.succeedSome({
              id: "node",
              name: "edge",
              restartPolicy: "no",
              watched: true,
            }),
            storageDir: Effect.succeedNone,
            lastUpdate: Effect.succeedSome({
              ...done,
              stage: "rolled_back",
              to: { version: "0.0.90" },
              failure: "0.0.90 is not ready: after 60s, store: never ready",
            }),
          });
          assert.deepInclude(restart, {
            status: "degraded",
            fix: [{ text: "Run this on the host:" }, { command: "alloco node start edge" }],
          });
          assert.include(restart?.found, "uses restart policy no");
          assert.deepInclude(update, { status: "report" });
          assert.include(
            update?.found,
            "The update to 0.0.90 rolled back at 2026-12-04T05:00:00.000Z: 0.0.90 is not ready",
          );
        }),
    );

    it.effect("reports a node that containerd does not watch", () =>
      Effect.gen(function* () {
        const { restart } = yield* checked({
          container: Effect.succeedSome({
            id: "node",
            name: "blue",
            restartPolicy: "always",
            watched: false,
          }),
          storageDir: Effect.succeedNone,
          lastUpdate: Effect.succeedNone,
        });
        assert.deepInclude(restart, {
          status: "degraded",
          fix: [{ text: "Run this on the host:" }, { command: "alloco node start blue" }],
        });
        assert.include(restart?.found, "containerd does not watch container blue");
      }),
    );

    it.effect("passes a node the engine restarts always, and a done update", () =>
      Effect.gen(function* () {
        const { restart, update } = yield* checked({
          container: Effect.succeedSome({
            id: "node",
            name: "alloco",
            restartPolicy: "always",
            watched: true,
          }),
          storageDir: Effect.succeedNone,
          lastUpdate: Effect.succeedSome(done),
        });
        assert.deepInclude(restart, { status: "pass", fix: null });
        assert.deepInclude(update, { status: "pass", fix: null });
      }),
    );

    it.effect("says a restart is a restart, the release unchanged", () =>
      Effect.gen(function* () {
        const rolled = yield* checked({
          container: Effect.succeedSome({
            id: "node",
            name: "alloco",
            restartPolicy: "always",
            watched: true,
          }),
          storageDir: Effect.succeedNone,
          lastUpdate: Effect.succeedSome({
            ...done,
            kind: "restart",
            stage: "rolled_back",
            failure: "check: The restarted node failed to start",
          }),
        });
        assert.deepInclude(rolled.update, {
          title: "The last restart was rolled back",
          status: "report",
          found:
            "The restart rolled back at 2026-12-04T05:00:00.000Z: check: The restarted node failed to start",
        });
        assert.notInclude(rolled.update?.found, "0.0.1");
        assert.notInclude(rolled.update?.effect, "release");
        const running = yield* checked({
          container: Effect.succeedSome({
            id: "node",
            name: "alloco",
            restartPolicy: "always",
            watched: true,
          }),
          storageDir: Effect.succeedNone,
          lastUpdate: Effect.succeedSome({
            ...done,
            kind: "restart",
            stage: "running",
            next: "either",
          }),
        });
        assert.include(running.update?.effect, "until the restart finishes or rolls back");
      }),
    );

    it.effect("says when the engine did not answer, and judges nothing outside a container", () =>
      Effect.gen(function* () {
        const unknown = yield* checked({
          container: Effect.fail("the engine is offline"),
          storageDir: Effect.succeedNone,
          lastUpdate: Effect.succeedNone,
        });
        assert.deepInclude(unknown.restart, { status: "report" });
        assert.include(unknown.restart?.found, "the engine is offline");
        assert.isUndefined(unknown.update);
        const outside = yield* checked(undefined);
        assert.isUndefined(outside.restart);
        assert.isUndefined(outside.update);
      }),
    );
  });
});
