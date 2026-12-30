import { Catalog, Ids } from "@alloco/contract";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Organisations } from "@alloco/server/access/Organisations.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { as, refused, type Sent } from "@alloco/server/api/TestHttp.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import * as TestOps from "@alloco/server/ops/TestOps.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";

import { booted, IMAGE, type Node, unitNamed, onNode, mortal, serversMade } from "#TestNode.ts";

const limits = (cpuMillis: number) => ({ cpuMillis, memoryMiB: 128, pidsLimit: 256 });
const app = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  kind: "app",
  limits: limits(1000),
  process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
  ...extra,
});

const create = (node: Node, json: unknown, who: { readonly cookie?: string } = {}) =>
  node.send.post(`/api/projects/${node.project.id}/units`, who.cookie ?? node.cookie, json);
const edit = (node: Node, unit: Ids.UnitId, json: unknown) =>
  node.send.patch(`/api/units/${unit}`, node.cookie, json);

const changeOf = (sent: Sent) => {
  if (sent.status >= 300)
    return Effect.die(`answered ${sent.status}: ${Formatter.format(sent.json)}`);
  return as(Catalog.UnitChange)(sent.json);
};

/** Waits for the change's operation, which must end done. */
const settled = Effect.fn("settled")(function* (change: Catalog.UnitChange) {
  if (change.operationId === null) return change.unit;
  const ended = yield* (yield* OperationRunner).awaitOperation(change.operationId);
  assert.strictEqual(ended.state, "done", ended.error ?? "");
  return change.unit;
});

const made = (node: Node, json: unknown) =>
  create(node, json).pipe(Effect.flatMap(changeOf), Effect.flatMap(settled));

/** Everything a refused create could have left behind, to compare before and after. */
const footprint = Effect.gen(function* () {
  return {
    units: yield* TestAccess.select`SELECT name FROM unit WHERE deleted_at IS NULL ORDER BY name`,
    volumes:
      yield* TestAccess.select`SELECT name FROM volume WHERE deleted_at IS NULL ORDER BY name`,
    ports: yield* TestAccess.select`SELECT container_port, protocol FROM unit_port ORDER BY 1`,
    claims: yield* TestAccess.select`SELECT host_port, protocol FROM port_claim ORDER BY 1`,
    mounts: yield* TestAccess.select`SELECT unit_id, volume_id FROM mount ORDER BY 1, 2`,
    variables: yield* TestAccess.select`SELECT key FROM variable ORDER BY key`,
    secrets: yield* TestAccess.select`SELECT count(*) FROM secret_version`,
    budget: yield* TestOps.budgetHolds,
    operations: yield* TestAccess.select`SELECT count(*) FROM operation`,
  };
});

/** CPU millis the engine runs each running server with. */
const liveCpu = Effect.gen(function* () {
  const control = yield* FakeEngineControl;
  const servers = yield* serversMade;
  return yield* Effect.forEach(
    servers,
    ({ id }) =>
      Effect.map(control.limitsOf(id), (limits) =>
        Math.round((limits.cpuQuotaMicros / limits.cpuPeriodMicros) * 1000),
      ),
    { concurrency: 1 },
  );
});

layer(TestStore.platform, { buildPerTest: true })("direct unit changes", (it) => {
  it.effect(
    "stages a stopped server on a port the host still holds, and starts it once freed",
    () =>
      onNode(function* (node) {
        const host = yield* FakeHostControl;
        yield* (yield* Organisations).addPortRange(node.admin, node.org, {
          fromPort: 32000,
          toPort: 32010,
        });
        // The server being replaced still runs outside alloco on its three ports.
        const held = [
          ["udp", 32000],
          ["tcp", 32001],
          ["tcp", 32002],
        ] as const;
        const holdAll = (holds: boolean) =>
          Effect.forEach(held, ([protocol, port]) => host.holdPort(protocol, port, holds), {
            concurrency: 1,
            discard: true,
          });
        yield* holdAll(true);
        const ports = Arr.map(held, ([protocol, hostPort], index) => ({
          containerPort: 6567 + index,
          protocol,
          hostPort,
        }));
        const refusedNow = yield* create(node, app("live", { ports, start: true }));
        assert.strictEqual(refusedNow.status, 409);
        const staged = yield* made(node, app("staged", { ports }));
        const start = node.send.post(`/api/units/${staged.id}/actions/start`, node.cookie);
        const refused = yield* start;
        assert.strictEqual(refused.status, 409);
        assert.include(
          Formatter.format(refused.json),
          "Ports 32000/udp, 32001/tcp, and 32002/tcp are in use by a process outside alloco",
        );
        yield* holdAll(false);
        const started = yield* start;
        assert.strictEqual(started.status, 200, Formatter.format(started.json));
        yield* TestLifecycle.started(staged.id);
        // Its own running container now holds the port, as the engine's proxy would: not a refusal.
        yield* holdAll(true);
        const again = yield* start;
        assert.strictEqual(again.status, 200, Formatter.format(again.json));
      }),
  );

  it.effect("commits a create whole or not at all, whichever check refuses it (PG-03)", () =>
    onNode(function* (node) {
      const organisations = yield* Organisations;
      yield* organisations.addPortRange(node.admin, node.org, { fromPort: 32000, toPort: 32010 });
      yield* TestAccess.setBudget(node.admin, node.org, {
        cpuMillis: 1500,
        memoryMiB: null,
        diskMiB: 1024,
      });
      yield* made(
        node,
        app("first", {
          ports: [{ containerPort: 80, protocol: "tcp", hostPort: 32000 }],
          start: true,
        }),
      );
      yield* (yield* FakeHostControl).holdPort("tcp", 32001, true);
      const everything = (overrides: Record<string, unknown>) =>
        app("second", {
          mounts: [{ target: "/data", create: { name: "fresh", capBytes: 64 * 1024 ** 2 } }],
          ports: [{ containerPort: 8080, protocol: "tcp", hostPort: 32002 }],
          variables: [{ key: "TOKEN", kind: "secret", value: "hunter2" }],
          start: true,
          ...overrides,
        });
      const before = yield* footprint;
      const cases: ReadonlyArray<readonly [string, Record<string, unknown>, 409 | 422]> = [
        ["a taken name", { name: "first" }, 409],
        [
          "a port another server publishes",
          { ports: [{ containerPort: 8080, protocol: "tcp", hostPort: 32000 }] },
          409,
        ],
        [
          "a port a host process holds",
          { ports: [{ containerPort: 8080, protocol: "tcp", hostPort: 32001 }] },
          409,
        ],
        [
          "a port outside the organisation's ranges",
          { ports: [{ containerPort: 8080, protocol: "tcp", hostPort: 40000 }] },
          409,
        ],
        ["a start over the CPU budget", { limits: limits(1000) }, 409],
        [
          "a volume over the disk budget",
          { mounts: [{ target: "/data", create: { name: "fresh", capBytes: 2 * 1024 ** 3 } }] },
          409,
        ],
        [
          "a start order on a missing server",
          { startsAfter: ["unt_00000000000000000000000000"] },
          422,
        ],
        [
          "a volume another user owns",
          {
            process: { image: IMAGE, user: { uid: 2000, gid: 2000 }, cmd: ["serve"] },
            mounts: [{ volumeId: node.volume.id, target: "/world" }],
          },
          422,
        ],
      ];
      for (const [why, overrides, status] of cases) {
        const answer = yield* refused(
          create(node, everything({ limits: limits(400), ...overrides })),
          status,
        );
        const after = yield* footprint;
        assert.deepStrictEqual(after, before, `${why} (${answer.code}) left something`);
      }
      yield* made(node, everything({ limits: limits(400) }));
      const second = yield* unitNamed(node, "second").pipe(Effect.flatMap(Effect.fromOption));
      assert.strictEqual(second.observedState, "running");
    }),
  );

  it.effect("keeps the larger claim across a crash before the engine confirmed, then settles", () =>
    Effect.gen(function* () {
      // The step's first transition never commits: the node dies before it confirmed.
      const { arm, diedDuring, first: dying, kept, resumed } = yield* mortal(2);
      const { unit, operationId } = yield* onNode(function* (node) {
        const resized = yield* made(node, app("resized", { start: true }));
        yield* arm;
        const shrink = yield* edit(node, resized.id, {
          revision: resized.revision,
          limits: limits(500),
        }).pipe(Effect.flatMap(changeOf));
        const operationId = yield* Effect.fromNullishOr(shrink.operationId);
        assert.isTrue(yield* diedDuring(operationId));
        assert.strictEqual(yield* TestOps.heldCpu(resized.id), 1000);
        assert.deepStrictEqual(yield* liveCpu, [1000]);
        return { unit: resized.id, operationId };
      }, dying);
      yield* booted(
        Effect.gen(function* () {
          const ended = yield* resumed(operationId);
          assert.strictEqual(ended.state, "done", ended.error ?? "");
          const held = yield* TestOps.heldCpu(unit);
          assert.strictEqual(held, 500);
          const live = yield* liveCpu;
          assert.deepStrictEqual(live, [500]);
        }),
        kept,
      );
    }),
  );
});
