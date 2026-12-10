/**
 * Pinning a server to cores: Configuration write on it to change, as its limits take, checked
 * against the node's cores and the server's CPU limit, filed in History, handed to Docker as a cpuset, and shown per core to every
 * member of the node without naming another organisation's servers.
 */
import { Access, Catalog, History, type Ids } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  answers,
  as,
  elsewhere,
  forbidden,
  harness,
  inviteBob,
  seed,
  type Send,
  signIn,
} from "#api/TestHttp.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

const decodeChange = as(Catalog.UnitChange);
const decodeSnapshot = as(Catalog.UnitSnapshot);
const decodeCores = as(Catalog.NodeCores);

const PinsRefusal = Schema.Struct({
  status: Schema.Literal(422),
  code: Schema.String,
  cores: Schema.Struct({
    count: Schema.Int,
    usable: Schema.String,
    outOfRange: Schema.Array(Schema.Int),
    pinned: Schema.Int,
    cpuMillis: Schema.Int,
  }),
});

const pin = Effect.fn("CorePins.pin")(function* (
  send: Send,
  cookie: string,
  unitId: string,
  body: object,
) {
  const { unit } = yield* send(`/v1/units/${unitId}`, { cookie }).pipe(
    Effect.flatMap((sent) => decodeSnapshot(sent.json)),
  );
  return yield* send(`/v1/units/${unitId}`, {
    method: "PATCH",
    cookie,
    json: { revision: unit.revision, ...body },
  });
});

layer(TestStore.platform, { buildPerTest: true })("core pinning", (it) => {
  describe("PATCH /v1/units/:unitId cpuPins", () => {
    it.effect("takes Configuration write on the server, as its limits do", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const admin = yield* signIn(send);
          const { first } = yield* seed(send, admin, org);
          const member = yield* inviteBob(send, admin, Access.orgScope(org));
          const bob = yield* signIn(send, "bob");

          const denied = yield* forbidden(pin(send, bob, first.id, { cpuPins: [0, 1] }));
          assert.deepStrictEqual(denied.missing, [
            {
              kind: "level",
              category: "config",
              level: "write",
              scope: Access.unitScope(first.id),
            },
          ]);

          yield* answers(
            send("/v1/memberships", {
              method: "POST",
              cookie: admin,
              json: {
                personId: member.person.id,
                scope: Access.unitScope(first.id),
                roleId: Access.HOST_ROLE_ID,
              },
            }),
            201,
          );
          const sent = yield* pin(send, bob, first.id, { cpuPins: [0, 1] });
          assert.strictEqual(sent.status, 200);
          const { unit } = yield* decodeChange(sent.json);
          assert.deepStrictEqual(unit.cpuPins, [0, 1]);
        }),
      ),
    );

    it.effect("names the cores a pinning lacks, and a CPU limit its cores cannot hold", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const admin = yield* signIn(send);
          const { first } = yield* seed(send, admin, org);

          const missing = yield* pin(send, admin, first.id, { cpuPins: [0, 4000, 4001] }).pipe(
            Effect.flatMap((sent) => as(PinsRefusal)(sent.json)),
          );
          assert.strictEqual(missing.code, "cpu_pin_out_of_range");
          assert.deepStrictEqual(missing.cores.outOfRange, [4000, 4001]);
          assert.deepStrictEqual([missing.cores.count, missing.cores.usable], [8, "0-7"]);

          const crowded = yield* pin(send, admin, first.id, {
            cpuPins: [0],
            limits: { cpuMillis: 1500, memoryMiB: 512, pidsLimit: 256 },
          }).pipe(Effect.flatMap((sent) => as(PinsRefusal)(sent.json)));
          assert.strictEqual(crowded.code, "cpu_limit_exceeds_pins");
          assert.deepStrictEqual([crowded.cores.pinned, crowded.cores.cpuMillis], [1, 1500]);

          const unsorted = yield* pin(send, admin, first.id, { cpuPins: [1, 0] });
          assert.strictEqual(unsorted.status, 400);

          yield* answers(pin(send, admin, first.id, { cpuPins: [0] }), 200);
          const raised = yield* pin(send, admin, first.id, {
            limits: { cpuMillis: 2000, memoryMiB: 1024, pidsLimit: 512 },
          }).pipe(Effect.flatMap((sent) => as(PinsRefusal)(sent.json)));
          assert.strictEqual(raised.code, "cpu_limit_exceeds_pins");
          assert.deepStrictEqual(
            [raised.cores.count, raised.cores.usable],
            [8, "0-7"],
            "the node's real count, though the pins did not change",
          );
        }),
      ),
    );

    it.effect("refuses a pin edit at a revision the server has moved past", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const admin = yield* signIn(send);
          const { first } = yield* seed(send, admin, org);
          const { unit } = yield* send(`/v1/units/${first.id}`, { cookie: admin }).pipe(
            Effect.flatMap((sent) => decodeSnapshot(sent.json)),
          );
          yield* answers(pin(send, admin, first.id, { cpuPins: [0] }), 200);
          const stale = yield* send(`/v1/units/${first.id}`, {
            method: "PATCH",
            cookie: admin,
            json: { revision: unit.revision, cpuPins: [1] },
          });
          assert.strictEqual(stale.status, 409);
          const { code } = yield* as(Schema.Struct({ code: Schema.String }))(stale.json);
          assert.strictEqual(code, "stale_revision");
          const after = yield* send(`/v1/units/${first.id}`, { cookie: admin }).pipe(
            Effect.flatMap((sent) => decodeSnapshot(sent.json)),
          );
          assert.deepStrictEqual(after.unit.cpuPins, [0]);
        }),
      ),
    );

    it.effect(
      "checks pins against the cores the node offers when they skip IDs, read at each edit",
      () => {
        const host = TestLifecycle.settableCores({ usable: [0, 1, 3] });
        return TestLifecycle.world(
          ({ org }) =>
            Effect.gen(function* () {
              const { send } = yield* harness;
              const admin = yield* signIn(send);
              const { first } = yield* seed(send, admin, org);

              const gap = yield* pin(send, admin, first.id, { cpuPins: [2, 3] }).pipe(
                Effect.flatMap((sent) => as(PinsRefusal)(sent.json)),
              );
              assert.strictEqual(gap.code, "cpu_pin_out_of_range");
              assert.deepStrictEqual(
                [gap.cores.count, gap.cores.usable, gap.cores.outOfRange],
                [3, "0-1,3", [2]],
              );
              yield* answers(pin(send, admin, first.id, { cpuPins: [1, 3] }), 200);

              const map = yield* send("/v1/node/cores", { cookie: admin }).pipe(
                Effect.flatMap((sent) => decodeCores(sent.json)),
              );
              assert.strictEqual(map.count, 3);
              assert.deepStrictEqual(
                Arr.map(map.cores, (use) => [use.core, use.pinned.length]),
                [
                  [0, 0],
                  [1, 1],
                  [3, 1],
                ],
              );

              // The VM grows core 2 back: the next edit sees it without a restart.
              yield* host.set({ usable: [0, 1, 2, 3] });
              yield* answers(pin(send, admin, first.id, { cpuPins: [2, 3] }), 200);
            }),
          { cores: host.cores },
        );
      },
    );

    it.effect("files the change in History and starts the container on its cores", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const admin = yield* signIn(send);
          const { first } = yield* seed(send, admin, org);
          yield* TestLifecycle.desire(first.id);
          yield* answers(pin(send, admin, first.id, { cpuPins: [0, 1] }), 200);
          yield* answers(pin(send, admin, first.id, { cpuPins: [1] }), 200);

          const history = yield* send(`/v1/history?scope=${Access.unitScope(first.id)}`, {
            cookie: admin,
          }).pipe(Effect.flatMap((sent) => as(History.HistoryPage)(sent.json)));
          assert.deepStrictEqual(
            Arr.map(
              Arr.filter(history.entries, (entry) => entry.verb === "unit.pins.changed"),
              (entry) => entry.detail,
            ),
            [
              { from: "0-1", to: "1" },
              { from: null, to: "0-1" },
            ],
          );

          yield* answers(
            send(`/v1/units/${first.id}/actions/start`, { method: "POST", cookie: admin }),
            200,
          );
          yield* TestLifecycle.started(first.id);
          const control = yield* FakeEngineControl;
          const created = yield* control.created;
          assert.deepStrictEqual(
            Arr.map(created, (body) => body.body.HostConfig.CpusetCpus),
            ["1"],
          );

          yield* answers(pin(send, admin, first.id, { cpuPins: null }), 200);
          const { unit } = yield* send(`/v1/units/${first.id}`, { cookie: admin }).pipe(
            Effect.flatMap((sent) => decodeSnapshot(sent.json)),
          );
          assert.isNull(unit.cpuPins);
          assert.deepStrictEqual(unit.config?.pendingRestartReasons, ["cpu_pins"]);
          const unpinned = yield* send(`/v1/history?scope=${Access.unitScope(first.id)}`, {
            cookie: admin,
          }).pipe(Effect.flatMap((sent) => as(History.HistoryPage)(sent.json)));
          assert.deepStrictEqual(
            Arr.findFirst(unpinned.entries, (entry) => entry.verb === "unit.pins.changed").pipe(
              Option.map((entry) => entry.detail),
              Option.getOrNull,
            ),
            { from: "1", to: null },
          );
        }),
      ),
    );
  });

  describe("starting a server whose pinned cores are gone", () => {
    const Refused = Schema.Struct({
      status: Schema.Literal(409),
      code: Schema.Literal("unit_not_startable"),
      detail: Schema.String,
    });
    const startsFailed = (send: Send, cookie: string, unitId: Ids.UnitId) =>
      send(`/v1/history?scope=${Access.unitScope(unitId)}`, { cookie }).pipe(
        Effect.flatMap((sent) => as(History.HistoryPage)(sent.json)),
        Effect.map(
          (page) => Arr.filter(page.entries, (entry) => entry.verb === "unit.start.failed").length,
        ),
      );

    it.effect("refuses a start by hand with 409, naming the cores the node lost", () => {
      const host = TestLifecycle.settableCores({ usable: [0, 1, 2, 3] });
      return TestLifecycle.world(
        ({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const admin = yield* signIn(send);
            const { first } = yield* seed(send, admin, org);
            yield* TestLifecycle.desire(first.id);
            yield* answers(pin(send, admin, first.id, { cpuPins: [2, 3] }), 200);
            yield* host.set({ usable: [0, 1, 3] });

            const refused = yield* send(`/v1/units/${first.id}/actions/start`, {
              method: "POST",
              cookie: admin,
            }).pipe(Effect.flatMap((sent) => as(Refused)(sent.json)));
            assert.strictEqual(
              refused.detail,
              "Pinned cores are no longer available, edit the pins. The node offers cores 0-1,3, not 2.",
            );
            const control = yield* FakeEngineControl;
            const created = yield* control.created;
            assert.deepStrictEqual(created, [], "nothing reached Docker");
          }),
        { cores: host.cores },
      );
    });

    it.effect("halts an automatic start once, with the reason, and retries nothing", () => {
      const host = TestLifecycle.settableCores({ usable: [0, 1, 2, 3] });
      return TestLifecycle.world(
        ({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const admin = yield* signIn(send);
            const { first } = yield* seed(send, admin, org);
            yield* TestLifecycle.desire(first.id);
            yield* answers(pin(send, admin, first.id, { cpuPins: [2] }), 200);
            yield* host.set({ usable: [0, 1] });

            const failed = yield* Effect.flip(TestLifecycle.startNow(first.id));
            assert.strictEqual(failed._tag, "PinsUnavailable");
            yield* TestClock.adjust("1 hour");
            yield* TestLifecycle.recorded;

            const { unit } = yield* send(`/v1/units/${first.id}`, { cookie: admin }).pipe(
              Effect.flatMap((sent) => decodeSnapshot(sent.json)),
            );
            assert.strictEqual(unit.observedState, "halted");
            assert.strictEqual(unit.runtime.haltedReason, "pins_unavailable");
            assert.strictEqual(
              unit.runtime.cause,
              "Pinned cores are no longer available, edit the pins. The node offers cores 0-1, not 2.",
            );
            const failures = yield* startsFailed(send, admin, first.id);
            assert.strictEqual(failures, 1);
            const control = yield* FakeEngineControl;
            const created = yield* control.created;
            assert.deepStrictEqual(created, [], "no retry reached Docker");
          }),
        { cores: host.cores },
      );
    });

    it.effect("lets an edit of its pins end the halt, stopped until someone starts it", () => {
      const host = TestLifecycle.settableCores({ usable: [0, 1, 2, 3] });
      return TestLifecycle.world(
        ({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const admin = yield* signIn(send);
            const { first } = yield* seed(send, admin, org);
            yield* TestLifecycle.desire(first.id);
            yield* answers(pin(send, admin, first.id, { cpuPins: [2] }), 200);
            yield* host.set({ usable: [0, 1] });
            yield* Effect.flip(TestLifecycle.startNow(first.id));
            yield* TestLifecycle.recorded;

            yield* answers(pin(send, admin, first.id, { cpuPins: [1] }), 200);
            yield* TestClock.adjust("1 hour");
            yield* TestLifecycle.recorded;
            const { unit } = yield* send(`/v1/units/${first.id}`, { cookie: admin }).pipe(
              Effect.flatMap((sent) => decodeSnapshot(sent.json)),
            );
            assert.deepStrictEqual(
              [unit.observedState, unit.wantedState, unit.runtime.cause, unit.runtime.haltedReason],
              ["stopped", "stopped", null, null],
            );
            const history = yield* send(`/v1/history?scope=${Access.unitScope(first.id)}`, {
              cookie: admin,
            }).pipe(Effect.flatMap((sent) => as(History.HistoryPage)(sent.json)));
            assert.deepStrictEqual(
              Arr.findFirst(history.entries, (entry) => entry.verb === "unit.pins.changed").pipe(
                Option.map((entry) => entry.detail),
                Option.getOrNull,
              ),
              { from: "2", to: "1", released: true },
            );
            const control = yield* FakeEngineControl;
            const idle = yield* control.created;
            assert.deepStrictEqual(idle, [], "nothing started by itself");

            yield* answers(
              send(`/v1/units/${first.id}/actions/start`, { method: "POST", cookie: admin }),
              200,
            );
            yield* TestLifecycle.started(first.id);
            const created = yield* control.created;
            assert.deepStrictEqual(
              Arr.map(created, (body) => body.body.HostConfig.CpusetCpus),
              ["1"],
            );
          }),
        { cores: host.cores },
      );
    });

    it.effect(
      "starts anyway when the node's cores cannot be read, on a host whose IDs skip",
      () => {
        const host = TestLifecycle.settableCores({ usable: [0, 1, 3] });
        return TestLifecycle.world(
          ({ org }) =>
            Effect.gen(function* () {
              const { send } = yield* harness;
              const admin = yield* signIn(send);
              const { first } = yield* seed(send, admin, org);
              yield* TestLifecycle.desire(first.id);
              yield* answers(pin(send, admin, first.id, { cpuPins: [3] }), 200);
              yield* host.unreadable;

              yield* TestLifecycle.startNow(first.id);
              yield* TestLifecycle.started(first.id);
              const { unit } = yield* send(`/v1/units/${first.id}`, { cookie: admin }).pipe(
                Effect.flatMap((sent) => decodeSnapshot(sent.json)),
              );
              assert.strictEqual(unit.observedState, "running");
              const failures = yield* startsFailed(send, admin, first.id);
              assert.strictEqual(failures, 0);
              const control = yield* FakeEngineControl;
              const created = yield* control.created;
              assert.deepStrictEqual(
                Arr.map(created, (body) => body.body.HostConfig.CpusetCpus),
                ["3"],
                "Docker decides",
              );
            }),
          { cores: host.cores },
        );
      },
    );

    it.effect("still checks an edit against the cores last read when sysfs fails", () => {
      const host = TestLifecycle.settableCores({ usable: [0, 1, 3] });
      return TestLifecycle.world(
        ({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const admin = yield* signIn(send);
            const { first } = yield* seed(send, admin, org);
            yield* host.unreadable;
            const gap = yield* pin(send, admin, first.id, { cpuPins: [2] }).pipe(
              Effect.flatMap((sent) => as(PinsRefusal)(sent.json)),
            );
            assert.deepStrictEqual(gap.cores.outOfRange, [2]);
            yield* answers(pin(send, admin, first.id, { cpuPins: [3] }), 200);
          }),
        { cores: host.cores },
      );
    });
  });

  describe("GET /v1/node/cores", () => {
    it.effect("lists every core, and hides servers of organisations the caller cannot see", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const admin = yield* signIn(send);
          const { first, second } = yield* seed(send, admin, org);
          const other = yield* elsewhere(send, admin);
          yield* answers(pin(send, admin, first.id, { cpuPins: [0] }), 200);
          yield* answers(pin(send, admin, second.id, { cpuPins: [0, 1] }), 200);
          yield* answers(pin(send, admin, other.unit.id, { cpuPins: [1] }), 200);
          yield* inviteBob(send, admin, Access.orgScope(org), Access.VIEWER_ROLE_ID);
          const viewer = yield* signIn(send, "bob");

          const seen = yield* send("/v1/node/cores", { cookie: viewer }).pipe(
            Effect.flatMap((sent) => decodeCores(sent.json)),
          );
          assert.strictEqual(seen.cores.length, seen.count);
          const named = (core: number) =>
            Arr.map(seen.cores[core]?.pinned ?? [], (pinner) =>
              pinner.kind === "unit" ? pinner.name : "hidden",
            );
          assert.deepStrictEqual(named(0), ["first", "second"]);
          assert.deepStrictEqual(named(1), ["second", "hidden"]);
          assert.isFalse(seen.cores[0]?.oversubscribed, "neither runs");

          const rename = (unitId: string, name: string) => pin(send, admin, unitId, { name });
          for (const name of ["aaa", "zzz", "mmm"]) {
            yield* answers(rename(second.id, name), 200);
            const map = yield* send("/v1/node/cores", { cookie: viewer }).pipe(
              Effect.flatMap((sent) => decodeCores(sent.json)),
            );
            assert.deepStrictEqual(
              Arr.map(map.cores[1]?.pinned ?? [], (pinner) => pinner.kind),
              ["unit", "hidden"],
              `a server named ${name} never moves the hidden one`,
            );
          }

          const all = yield* send("/v1/node/cores", { cookie: admin }).pipe(
            Effect.flatMap((sent) => decodeCores(sent.json)),
          );
          assert.isTrue(
            Arr.every(all.cores[1]?.pinned ?? [], (pinner) => pinner.kind === "unit"),
            "the node admin sees every organisation",
          );
        }),
      ),
    );

    it.effect("flags a core two running servers are pinned to as oversubscribed", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const admin = yield* signIn(send);
          const { first, second } = yield* seed(send, admin, org);
          yield* answers(pin(send, admin, first.id, { cpuPins: [0, 1] }), 200);
          yield* answers(pin(send, admin, second.id, { cpuPins: [1, 2] }), 200);
          const flags = Effect.map(
            Effect.flatMap(send("/v1/node/cores", { cookie: admin }), (sent) =>
              decodeCores(sent.json),
            ),
            (map) => Arr.map(map.cores.slice(0, 3), (use) => use.oversubscribed),
          );
          for (const unit of [first, second]) {
            yield* TestLifecycle.desire(unit.id);
            yield* answers(
              send(`/v1/units/${unit.id}/actions/start`, { method: "POST", cookie: admin }),
              200,
            );
            yield* TestLifecycle.started(unit.id);
          }
          const oversubscribed = yield* flags;
          assert.deepStrictEqual(oversubscribed, [false, true, false]);
        }),
      ),
    );

    it.effect("refuses someone who is a member of no organisation on the node", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const admin = yield* signIn(send);
          const membership = yield* inviteBob(send, admin, Access.orgScope(org));
          yield* answers(
            send(`/v1/memberships/${membership.id}`, { method: "DELETE", cookie: admin }),
            204,
          );
          const outside = yield* signIn(send, "bob");
          const refused = yield* forbidden(send("/v1/node/cores", { cookie: outside }));
          assert.deepStrictEqual(refused.missing, []);
        }),
      ),
    );
  });
});
