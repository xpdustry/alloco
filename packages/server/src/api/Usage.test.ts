import { Access, Runtime } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { ADMIN } from "#access/TestAccess.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  as,
  refused,
  revisionAt,
  elsewhere,
  harness,
  inviteBob,
  MiB,
  makeVolume,
  seed,
  signIn,
} from "./TestHttp.ts";

const decodeUsage = as(Runtime.OrganisationUsageSnapshot);

layer(TestStore.platform, { buildPerTest: true })("organisation usage", (it) => {
  describe("GET /v1/orgs/:orgId/usage", () => {
    it.effect(
      "counts each unit once from the catalog: one that runs, and one an operation holds",
      () =>
        TestLifecycle.world(({ admin, org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const { project, first, second } = yield* seed(send, cookie, org);
            const volume = yield* makeVolume(send, cookie, project.id, "world");
            const usage = (who = cookie) =>
              send(`/v1/orgs/${org}/usage`, { cookie: who }).pipe(
                Effect.flatMap((sent) => decodeUsage(sent.json)),
                Effect.map((snapshot) => snapshot.usage),
              );

            const idle = yield* usage();
            assert.deepStrictEqual(idle, {
              organisationId: org,
              budget: ADMIN.budget,
              held: { cpuMillis: 0, memoryMiB: 0, diskMiB: 64 },
              free: {
                cpuMillis: ADMIN.budget.cpuMillis,
                memoryBytes: (ADMIN.budget.memoryMiB ?? 0) * MiB,
                diskBytes: ((ADMIN.budget.diskMiB ?? 0) - 64) * MiB,
              },
              holds: [],
            });

            yield* TestLifecycle.desire(first.id);
            yield* TestLifecycle.mount(first.id, volume.id, "/data");
            yield* answers(
              send(`/v1/units/${first.id}/actions/start`, { method: "POST", cookie }),
              200,
            );
            yield* TestLifecycle.started(first.id);
            const stuck = yield* TestLifecycle.stuckOperation(admin, second.id);

            const busy = yield* usage();
            const holds = new Map(busy.holds.map((held) => [held.unitId, held]));
            assert.strictEqual(busy.holds.length, 2);
            assert.deepInclude(holds.get(first.id), {
              cpuMillis: first.limits.cpuMillis,
              memoryMiB: first.limits.memoryMiB,
              ownerOperationId: null,
              users: [{ kind: "runtime" }],
            });
            assert.deepInclude(holds.get(second.id), {
              cpuMillis: second.limits.cpuMillis,
              memoryMiB: second.limits.memoryMiB,
              ownerOperationId: stuck,
              users: [],
            });
            assert.deepStrictEqual(busy.held, {
              cpuMillis: first.limits.cpuMillis + second.limits.cpuMillis,
              memoryMiB: first.limits.memoryMiB + second.limits.memoryMiB,
              diskMiB: 64,
            });

            yield* inviteBob(send, cookie, Access.unitScope(first.id));
            const bob = yield* signIn(send, "bob");
            yield* answersProblem(send(`/v1/orgs/${org}/usage`, { cookie: bob }), 403);
            const other = yield* elsewhere(send, cookie);
            yield* answersProblem(send(`/v1/orgs/${other.org.id}/usage`, { cookie: bob }), 404);
          }),
        ),
    );

    it.effect("admits past any cap on an unlimited axis, and still counts what is held there", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project, first } = yield* seed(send, cookie, org);
          const setBudget = (budget: Access.Budget) =>
            revisionAt(send, cookie, `/v1/orgs/${org}`, "organisation").pipe(
              Effect.flatMap((revision) =>
                send(`/v1/orgs/${org}/budget`, {
                  method: "PUT",
                  cookie,
                  json: { ...budget, revision },
                }),
              ),
              Effect.flatMap((sent) => as(Access.Organisation)(sent.json)),
              Effect.map((organisation) => organisation.budget),
            );
          const usage = send(`/v1/orgs/${org}/usage`, { cookie }).pipe(
            Effect.flatMap((sent) => decodeUsage(sent.json)),
            Effect.map((snapshot) => snapshot.usage),
          );
          const tib = 1024 * 1024 * MiB;

          const diskOnly = { cpuMillis: 0, memoryMiB: 0, diskMiB: null };
          const diskOnlySet = yield* setBudget(diskOnly);
          assert.deepStrictEqual(diskOnlySet, diskOnly);
          const huge = yield* send(`/v1/projects/${project.id}/volumes`, {
            method: "POST",
            cookie,
            json: { name: "huge", capBytes: tib, ownerUid: 1000, ownerGid: 1000 },
          }).pipe(Effect.flatMap((sent) => as(Runtime.Volume)(sent.json)));
          yield* answers(
            send(`/v1/volumes/${huge.id}/cap`, {
              method: "PATCH",
              cookie,
              json: { capBytes: 2 * tib, revision: huge.revision },
            }),
            200,
          );
          yield* TestLifecycle.desire(first.id);
          yield* refused(
            send(`/v1/units/${first.id}/actions/start`, { method: "POST", cookie }),
            409,
          );

          const unlimitedSet = yield* setBudget(Access.UNLIMITED_BUDGET);
          assert.deepStrictEqual(unlimitedSet, { cpuMillis: null, memoryMiB: null, diskMiB: null });
          yield* answers(
            send(`/v1/units/${first.id}/actions/start`, { method: "POST", cookie }),
            200,
          );
          yield* TestLifecycle.started(first.id);
          const open = yield* usage;
          assert.deepStrictEqual(
            [open.budget, open.held],
            [
              Access.UNLIMITED_BUDGET,
              {
                cpuMillis: first.limits.cpuMillis,
                memoryMiB: first.limits.memoryMiB,
                diskMiB: 2 * 1024 * 1024,
              },
            ],
          );

          const capped = { cpuMillis: null, memoryMiB: null, diskMiB: 1024 };
          const cappedSet = yield* setBudget(capped);
          assert.deepStrictEqual(cappedSet, capped);
          yield* refused(
            send(`/v1/projects/${project.id}/volumes`, {
              method: "POST",
              cookie,
              json: { name: "more", capBytes: MiB, ownerUid: 1000, ownerGid: 1000 },
            }),
            409,
          );
          const after = yield* usage;
          assert.deepStrictEqual(after.budget, capped);
          assert.deepStrictEqual(after.free, {
            cpuMillis: null,
            memoryBytes: null,
            diskBytes: 1024 * MiB - 2 * tib,
          });
        }),
      ),
    );

    it.effect(
      "sums volume caps past a safe integer exactly: usage, a server's new volume and another",
      () =>
        TestLifecycle.world(({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const { project } = yield* seed(send, cookie, org);
            yield* answers(
              send(`/v1/orgs/${org}/budget`, {
                method: "PUT",
                cookie,
                json: {
                  ...Access.UNLIMITED_BUDGET,
                  revision: yield* revisionAt(send, cookie, `/v1/orgs/${org}`, "organisation"),
                },
              }),
              200,
            );
            const giB = 1024 * MiB;
            const huge = 4_000_000 * giB;
            const create = (name: string) =>
              send(`/v1/projects/${project.id}/volumes`, {
                method: "POST",
                cookie,
                json: { name, capBytes: huge, ownerUid: 1000, ownerGid: 1000 },
              });
            for (const name of ["a", "b", "c"]) yield* answers(create(name), 201);
            assert.isAbove(3 * huge, Number.MAX_SAFE_INTEGER);

            const usage = yield* send(`/v1/orgs/${org}/usage`, { cookie }).pipe(
              Effect.flatMap((sent) => decodeUsage(sent.json)),
            );
            assert.strictEqual(usage.usage.held.diskMiB, 3 * 4_000_000 * 1024);
            assert.deepStrictEqual(usage.usage.free, {
              cpuMillis: null,
              memoryBytes: null,
              diskBytes: null,
            });

            // A server made with its own new volume admits that cap against the summed three.
            yield* answers(
              send(`/v1/projects/${project.id}/units`, {
                method: "POST",
                cookie,
                json: {
                  name: "beside",
                  kind: "app",
                  process: { image: "registry.example/paper@sha256:abc", user: { uid: 1, gid: 1 } },
                  mounts: [{ create: { name: "e", capBytes: huge }, target: "/data" }],
                },
              }),
              201,
            );

            yield* answers(create("d"), 201);
          }),
        ),
    );
  });
});
