import { Access, Catalog, Ids, TokenExtension } from "@alloco/contract";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Organisations } from "@alloco/server/access/OrganisationService.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import {
  as,
  Created,
  forbidden,
  inviteBob,
  refused,
  type Sent,
  signIn,
} from "@alloco/server/api/TestHttp.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import * as TestOps from "@alloco/server/ops/TestOps.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import * as FakeHelpers from "@alloco/server/units/FakeHelpers.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { booted, decodeAccepted, game, IMAGE, type Node, setUp, unitNamed } from "#TestNode.ts";

const limits = (cpuMillis: number) => ({ cpuMillis, memoryMiB: 128, pidsLimit: 256 });
const app = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  kind: "app",
  limits: limits(1000),
  process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
  ...extra,
});

const create = (node: Node, json: unknown, who: { readonly cookie?: string } = {}) =>
  node.send(`/v1/projects/${node.project.id}/units`, {
    method: "POST",
    cookie: who.cookie ?? node.cookie,
    json,
  });
const edit = (node: Node, unit: Ids.UnitId, json: unknown) =>
  node.send(`/v1/units/${unit}`, { method: "PATCH", cookie: node.cookie, json });
const remove = (node: Node, unit: Ids.UnitId) =>
  node.send(`/v1/units/${unit}`, { method: "DELETE", cookie: node.cookie });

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

const accepted = Effect.fn("accepted")(function* (sent: Sent) {
  assert.strictEqual(sent.status, 202, Formatter.format(sent.json));
  const { operationId } = yield* decodeAccepted(sent.json);
  return yield* (yield* OperationRunner).awaitOperation(operationId);
});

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
  const created = yield* control.created;
  const servers = Arr.filter(created, ({ resolved }) => resolved.labels[Label.kind] === "server");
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
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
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
          const start = node.send(`/v1/units/${staged.id}/actions/start`, {
            method: "POST",
            cookie: node.cookie,
          });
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
      ),
  );

  it.effect("commits a create whole or not at all, whichever check refuses it (PG-03)", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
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
    ),
  );

  it.effect(
    "admits a recipe run's limits against the budget, though a stopped server saves them",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const paper = yield* made(node, { ...game(node), limits: limits(500), start: false });
          yield* TestAccess.setBudget(node.admin, node.org, {
            cpuMillis: 1000,
            memoryMiB: null,
            diskMiB: null,
          });
          const grown = yield* edit(node, paper.id, {
            revision: paper.revision,
            limits: limits(2000),
          }).pipe(Effect.flatMap(changeOf), Effect.flatMap(settled));
          assert.strictEqual(grown.limits.cpuMillis, 2000, "a stopped server saves any limits");
          const before = yield* footprint;
          for (const phase of ["install", "update", "reinstall"] as const) {
            const run = node.send(`/v1/units/${paper.id}/actions/${phase}`, {
              method: "POST",
              cookie: node.cookie,
            });
            const over = yield* refused(run, 409);
            assert.strictEqual(over.code, "budget_exceeded", phase);
          }
          const after = yield* footprint;
          assert.deepStrictEqual(after, before, "nothing ran, nothing is held");
        }),
      ),
  );

  it.effect("does not count what a stopped server holds toward another's start (PG-02)", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* TestAccess.setBudget(node.admin, node.org, {
          cpuMillis: 1000,
          memoryMiB: null,
          diskMiB: null,
        });
        yield* made(node, app("running", { start: true }));
        const stopped = yield* made(node, app("stopped"));
        const before = yield* footprint;
        const over = yield* refused(create(node, app("replacement", { start: true })), 409);
        assert.strictEqual(over.code, "budget_exceeded");
        const after = yield* footprint;
        assert.deepStrictEqual(after, before);
        yield* Effect.flatMap(remove(node, stopped.id), accepted);
        yield* refused(create(node, app("replacement", { start: true })), 409);
        const replacement = yield* unitNamed(node, "replacement");
        assert.isTrue(Option.isNone(replacement));
      }),
    ),
  );

  it.effect("holds the larger CPU claim until the engine confirms a shrink (PG-01)", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* TestAccess.setBudget(node.admin, node.org, {
          cpuMillis: 1000,
          memoryMiB: null,
          diskMiB: null,
        });
        const incumbent = yield* made(node, app("incumbent", { start: true }));
        const control = yield* FakeEngineControl;
        yield* control.failNext("update container");
        const shrink = yield* edit(node, incumbent.id, {
          revision: incumbent.revision,
          limits: limits(500),
        }).pipe(Effect.flatMap(changeOf));
        const operationRunner = yield* OperationRunner;
        const shrinkId = yield* Effect.fromNullishOr(shrink.operationId);
        const failed = yield* operationRunner.awaitOperation(shrinkId);
        assert.notStrictEqual(failed.state, "done");
        const stillLive = yield* liveCpu;
        assert.deepStrictEqual(stillLive, [1000], "the engine still runs the old limits");
        const held = yield* TestOps.heldCpu(incumbent.id);
        assert.strictEqual(held, 1000);
        const incoming = yield* refused(
          create(node, app("incoming", { limits: limits(500), start: true })),
          409,
        );
        assert.strictEqual(incoming.code, "budget_exceeded");

        // An operation waiting on a person is let go: what it held on the budget stays held.
        if (failed.state === "needs_attention") {
          const abandoned = yield* node.send(`/v1/operations/${failed.id}/recover`, {
            method: "POST",
            cookie: node.cookie,
            json: { decision: "abandon" },
          });
          assert.strictEqual(abandoned.status, 200, Formatter.format(abandoned.json));
        }
        const stillHeld = yield* TestOps.heldCpu(incumbent.id);
        assert.strictEqual(stillHeld, 1000);
        // The shrink is saved; the engine still runs the old limits until a restart, and says so.
        const restored = yield* unitNamed(node, "incumbent").pipe(
          Effect.flatMap(Effect.fromOption),
        );
        assert.strictEqual(restored.limits.cpuMillis, 500);
        assert.isTrue(restored.config?.pendingRestart, "the container runs the old limits");

        // Growing past the budget is refused in the request, and changes nothing.
        const grown = yield* refused(
          edit(node, incumbent.id, { revision: restored.revision, limits: limits(2000) }),
          409,
        );
        assert.strictEqual(grown.code, "budget_exceeded");
        const after = yield* unitNamed(node, "incumbent").pipe(Effect.flatMap(Effect.fromOption));
        assert.strictEqual(after.revision, restored.revision);

        // Asked again, the engine confirms: the claim comes down and frees the budget it held.
        yield* edit(node, incumbent.id, {
          revision: restored.revision,
          limits: limits(500),
        }).pipe(Effect.flatMap(changeOf), Effect.flatMap(settled));
        const shrunk = yield* liveCpu;
        assert.deepStrictEqual(shrunk, [500]);
        const settledClaim = yield* TestOps.heldCpu(incumbent.id);
        assert.strictEqual(settledClaim, 500);
        yield* made(node, app("incoming", { limits: limits(500), start: true }));
        const both = yield* liveCpu;
        assert.isAtMost(
          Arr.reduce(both, 0, (sum, cpu) => sum + cpu),
          1000,
        );
      }),
    ),
  );

  it.effect("keeps the larger claim across a crash before the engine confirmed, then settles", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      // One engine for both boots: the second finds the container the first left running.
      const shared = yield* Layer.build(
        TestOps.scriptedWorkers((body) =>
          Effect.succeed(
            Option.getOrElse(FakeHelpers.succeeded(body), () => ({ exitCode: 0, logs: "" })),
          ),
        ),
      );
      const engine = Layer.succeedContext(shared);
      const stalled = yield* Deferred.make<void>();
      let armed = false;
      let seen = 0;
      const first = yield* booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const unit = yield* made(node, app("resized", { start: true }));
          armed = true;
          const shrink = yield* edit(node, unit.id, {
            revision: unit.revision,
            limits: limits(500),
          }).pipe(Effect.flatMap(changeOf));
          yield* Deferred.await(stalled);
          const claim = yield* TestOps.heldCpu(unit.id);
          assert.strictEqual(claim, 1000);
          const live = yield* liveCpu;
          assert.deepStrictEqual(live, [1000]);
          return { unit: unit.id, operationId: shrink.operationId };
        }),
        {
          directory,
          engine,
          // The step's first transition never commits: the node dies before it confirmed.
          onEvents: (events) => {
            if (!armed) return Effect.void;
            seen += events.filter(({ draft }) => draft.type === "operation.changed").length;
            return seen >= 2
              ? Effect.interruptible(
                  Deferred.succeed(stalled, undefined).pipe(Effect.andThen(Effect.never)),
                )
              : Effect.void;
          },
        },
      );
      armed = false;
      if (first.operationId === null) return yield* Effect.die("the shrink runs an operation");
      const operationId = first.operationId;
      yield* booted(
        Effect.gen(function* () {
          const operationRunner = yield* OperationRunner;
          yield* operationRunner.resumeAll;
          const ended = yield* operationRunner.awaitOperation(operationId);
          assert.strictEqual(ended.state, "done", ended.error ?? "");
          const claim = yield* TestOps.heldCpu(first.unit);
          assert.strictEqual(claim, 500);
          const live = yield* liveCpu;
          assert.deepStrictEqual(live, [500]);
        }),
        { directory, engine },
      );
    }),
  );

  it.effect("refuses deleting a server others start after, then deletes it alone", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const base = yield* made(
          node,
          app("base", { mounts: [{ volumeId: node.volume.id, target: "/data" }] }),
        );
        const after = yield* made(node, app("after", { startsAfter: [base.id] }));
        const blocked = yield* refused(remove(node, base.id), 422);
        assert.strictEqual(blocked.code, "invalid_dependency");
        assert.include(blocked.detail, "after starts after base");
        const kept = yield* unitNamed(node, "base");
        assert.isTrue(Option.isSome(kept));
        const dependant = yield* Effect.flatMap(remove(node, after.id), accepted);
        assert.strictEqual(dependant.state, "done");
        const removed = yield* Effect.flatMap(remove(node, base.id), accepted);
        assert.strictEqual(removed.state, "done");
        const gone = yield* unitNamed(node, "base");
        assert.isTrue(Option.isNone(gone));
        const volumes = yield* TestAccess.select`SELECT name FROM volume WHERE deleted_at IS NULL`;
        assert.deepStrictEqual(volumes, [["world"]], "its volumes stay");
      }),
    ),
  );

  it.effect("does a repeated request's work once (P-03)", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const game = yield* made(node, {
          name: "paper",
          kind: "game",
          recipeRevisionId: node.revision,
          mounts: [{ volumeId: node.volume.id, target: "/data" }],
        });
        const install = () =>
          node.send(`/v1/units/${game.id}/actions/install`, {
            method: "POST",
            cookie: node.cookie,
          });
        const twice = yield* Effect.all([install(), install()], { concurrency: 2 });
        assert.deepStrictEqual(
          twice.map(({ status }) => status),
          [202, 202],
          Formatter.format(twice.map(({ json }) => json)),
        );
        const ids = yield* Effect.forEach(
          twice,
          (sent) => Effect.map(decodeAccepted(sent.json), ({ operationId }) => operationId),
          { concurrency: 1 },
        );
        assert.strictEqual(ids[0], ids[1], "the second click answers the first's operation");
        const runs =
          yield* TestAccess.select`SELECT count(*) FROM operation WHERE kind = 'unit.install'`;
        assert.deepStrictEqual(runs, [[1]]);
        const installId = yield* Effect.fromNullishOr(ids[0]);
        yield* (yield* OperationRunner).awaitOperation(installId);

        // The same edit twice: answered with its running operation, or stale once it ended.
        const before =
          yield* TestAccess.select`SELECT count(*) FROM operation WHERE kind = 'unit.update'`;
        const edits = yield* Effect.forEach(
          [0, 1],
          () => edit(node, game.id, { revision: game.revision, limits: limits(700) }),
          { concurrency: 2 },
        );
        const answered = Arr.filter(edits, ({ status }) => status === 200);
        assert.include([1, 2], answered.length);
        assert.isTrue(Arr.every(edits, ({ status }) => status === 200 || status === 409));
        const after =
          yield* TestAccess.select`SELECT count(*) FROM operation WHERE kind = 'unit.update'`;
        assert.strictEqual(Number(after[0]?.[0]) - Number(before[0]?.[0]), 1, "the edit ran once");
        const creates = yield* Effect.all([create(node, app("once")), create(node, app("once"))], {
          concurrency: 2,
        });
        assert.deepStrictEqual(
          creates.map(({ status }) => status).toSorted((a, b) => a - b),
          [201, 409],
        );
      }),
    ),
  );

  it.effect(
    "allows, refuses and conceals every direct endpoint, and runs once a token is extended",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const sibling = yield* node
            .send(`/v1/orgs/${node.org}/projects`, {
              method: "POST",
              cookie: node.cookie,
              json: { name: "other" },
            })
            .pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
          yield* inviteBob(node.send, node.cookie, Access.orgScope(node.org));
          const bob = yield* signIn(node.send, "bob");
          const token = (name: string, scope: Access.Scope, roleId: Ids.RoleId) =>
            node
              .send("/v1/me/tokens", {
                method: "POST",
                cookie: node.cookie,
                json: { expiresAt: null, name, grants: [{ scope, roleId }] },
              })
              .pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
          const reader = () => token("agent", Access.orgScope(node.org), Access.VIEWER_ROLE_ID);
          /** What the owner does on opening the link a refusal carried: adds exactly what it asks. */
          const extend = Effect.fn("extend")(function* (held: Access.AgentToken, link: string) {
            const url = new URL(link, "http://link.invalid");
            const extension = TokenExtension.parse(url.pathname, url.search);
            assert.strictEqual(extension?.tokenId, held.id);
            const updated = yield* node.send(`/v1/me/tokens/${held.id}`, {
              method: "PATCH",
              cookie: node.cookie,
              json: { grants: [...held.grants, ...(extension?.add ?? [])] },
            });
            assert.strictEqual(updated.status, 200, Formatter.format(updated.json));
            return yield* as(Access.AgentToken)(updated.json);
          });
          const stranger = (yield* token(
            "stranger",
            Access.projectScope(sibling.id),
            Access.OWNER_ROLE_ID,
          )).secret;
          const game = (name: string) =>
            made(node, {
              name,
              kind: "game",
              recipeRevisionId: node.revision,
              mounts: [
                { create: { name: `${name}-data`, capBytes: 1024 * 1024 }, target: "/data" },
              ],
            });
          type Who = { readonly cookie: string } | { readonly bearer: string };
          const call =
            (
              path: (unit: Catalog.Unit) => string,
              method: "POST" | "PATCH" | "DELETE",
              json?: (unit: Catalog.Unit) => unknown,
            ) =>
            (unit: Catalog.Unit, who: Who) =>
              node.send(path(unit), {
                method,
                ...who,
                ...(json === undefined ? {} : { json: json(unit) }),
              });
          const endpoints = [
            [
              "catalog.createUnit",
              call(
                () => `/v1/projects/${node.project.id}/units`,
                "POST",
                (unit) => app(`${unit.name}-new`),
              ),
              201,
            ],
            [
              "catalog.updateUnit",
              call(
                (unit) => `/v1/units/${unit.id}`,
                "PATCH",
                (unit) => ({ revision: unit.revision, limits: limits(600) }),
              ),
              200,
            ],
            ["catalog.deleteUnit", call((unit) => `/v1/units/${unit.id}`, "DELETE"), 202],
            [
              "runtime.runInstall",
              call((unit) => `/v1/units/${unit.id}/actions/install`, "POST"),
              202,
            ],
            [
              "runtime.runUpdate",
              call((unit) => `/v1/units/${unit.id}/actions/update`, "POST"),
              202,
            ],
            [
              "runtime.runReinstall",
              call((unit) => `/v1/units/${unit.id}/actions/reinstall`, "POST"),
              202,
            ],
          ] as const;
          for (const [name, send, ok] of endpoints) {
            const target = yield* game(`${name.split(".")[1]?.toLowerCase()}`);
            const concealed = yield* send(target, { bearer: stranger });
            assert.strictEqual(
              concealed.status,
              404,
              `${name} conceals the server from a stranger`,
            );
            const denied = yield* send(target, { cookie: bob });
            assert.strictEqual(denied.status, 403, `${name} refuses a viewer`);
            const agent = yield* reader();
            // The change's own right is asked before anything is read for it; all it needs beyond
            // that comes in one refusal, so its owner opens two links at most.
            let extended = yield* send(target, { bearer: agent.secret });
            assert.strictEqual(extended.status, 403, `${name} refuses a reading token`);
            let held = agent.token;
            for (let opened = 0; extended.status === 403 && opened < 2; opened++) {
              const denial = yield* forbidden(Effect.succeed(extended));
              assert.isNotEmpty(denial.missing, `${name} names what the token lacks`);
              const link = yield* Effect.fromNullishOr(denial.extendUrl);
              held = yield* extend(held, link);
              extended = yield* send(target, { bearer: agent.secret });
            }
            assert.strictEqual(
              extended.status,
              ok,
              `${name} runs once its owner extends the token: ${Formatter.format(extended.json)}`,
            );
            yield* settledAnswer(extended);
            const fresh = yield* game(`${name.split(".")[1]?.toLowerCase()}-admin`);
            const allowed = yield* send(fresh, { cookie: node.cookie });
            assert.strictEqual(
              allowed.status,
              ok,
              `${name} runs for its owner: ${Formatter.format(allowed.json)}`,
            );
            yield* settledAnswer(allowed);
          }
          const powered = yield* game("powered");
          const agent = (yield* reader()).secret;
          for (const action of ["start", "stop", "restart"] as const) {
            const power = (bearer: string) =>
              node.send(`/v1/units/${powered.id}/actions/${action}`, { method: "POST", bearer });
            assert.strictEqual(
              (yield* power(stranger)).status,
              404,
              `${action} conceals the server from a token granted elsewhere, as a change does`,
            );
            const denial = yield* forbidden(power(agent));
            assert.deepStrictEqual(
              denial.missing,
              [
                {
                  kind: "permission",
                  permission: "power.control",
                  scope: Access.unitScope(powered.id),
                },
              ],
              `${action} refuses a token that only reads the server`,
            );
          }
        }),
      ),
  );
});

const NamesOperation = Schema.Struct({ operationId: Schema.NullOr(Ids.OperationId) });
const decodeNamesOperation = Schema.decodeUnknownOption(NamesOperation);

/** Waits for whatever operation an answer names, created, changed or accepted. */
const settledAnswer = Effect.fn("settledAnswer")(function* (sent: Sent) {
  const named = decodeNamesOperation(sent.json);
  if (Option.isNone(named) || named.value.operationId === null) return;
  const ended = yield* (yield* OperationRunner).awaitOperation(named.value.operationId);
  assert.strictEqual(ended.state, "done", ended.error ?? "");
});
