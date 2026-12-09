import { Access, Backups, Runtime } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import { REQUEST_ID_HEADER } from "./Security.ts";
import {
  answers,
  answersProblem,
  as,
  elsewhere,
  harness,
  inviteBob,
  makeVolume,
  refused,
  seed,
  signIn,
} from "./TestHttp.ts";

const decodePolicy = as(Backups.BackupPolicy);
const decodeAccepted = as(Backups.OperationAccepted);
const decodeLine = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const quiet: TestLifecycle.Helpers = () => Effect.succeed({ exitCode: 0, logs: "" });

layer(TestStore.platform, { buildPerTest: true })("backup routes", (it) => {
  describe("policies", () => {
    it.effect(
      "creates, updates and deletes a policy with a replacement, within its organisation",
      () =>
        TestLifecycle.world(({ org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const base = `/v1/orgs/${org}/backup-policies`;
            const create = (name: string) =>
              send(base, {
                method: "POST",
                cookie,
                json: { name, tiers: { daily: 7 }, destination: { kind: "local" } },
              });
            const made = yield* create("nightly");
            assert.strictEqual(made.status, 201);
            const nightly = yield* decodePolicy(made.json);
            const weekly = yield* create("weekly").pipe(
              Effect.flatMap((sent) => decodePolicy(sent.json)),
            );
            yield* refused(create("nightly"), 409);
            yield* refused(
              send(base, {
                method: "POST",
                cookie,
                json: {
                  name: "remote",
                  tiers: {},
                  destination: {
                    kind: "s3",
                    integrationId: `int_${"0".repeat(26)}`,
                    bucket: "b",
                    region: "eu",
                    prefix: "",
                    addressing: "path",
                  },
                },
              }),
              422,
            );

            const updated = yield* send(`/v1/backup-policies/${nightly.id}`, {
              method: "PATCH",
              cookie,
              json: { tiers: { daily: 3, weekly: 2 }, revision: nightly.revision },
            }).pipe(Effect.flatMap((sent) => decodePolicy(sent.json)));
            assert.deepStrictEqual(updated.tiers, { daily: 3, weekly: 2 });

            yield* answers(
              send(`/v1/backup-policies/${nightly.id}?replacement=${weekly.id}`, {
                method: "DELETE",
                cookie,
              }),
              204,
            );
            const listed = yield* send(base, { cookie }).pipe(
              Effect.flatMap((sent) => as(Backups.BackupPolicyList)(sent.json)),
            );
            assert.deepStrictEqual(
              Arr.map(listed.policies, (policy) => policy.name),
              ["weekly"],
            );

            yield* inviteBob(send, cookie, Access.orgScope(org));
            const bob = yield* signIn(send, "bob");
            yield* answersProblem(
              send(base, {
                method: "POST",
                cookie: bob,
                json: { name: "mine", tiers: {}, destination: { kind: "local" } },
              }),
              403,
            );
            const other = yield* elsewhere(send, cookie);
            const theirs = yield* send(`/v1/orgs/${other.org.id}/backup-policies`, {
              method: "POST",
              cookie,
              json: { name: "theirs", tiers: {}, destination: { kind: "local" } },
            }).pipe(Effect.flatMap((sent) => decodePolicy(sent.json)));
            const hidden = yield* send(`/v1/backup-policies/${theirs.id}`, {
              method: "PATCH",
              cookie: bob,
              json: { name: "taken", revision: 1 },
            });
            yield* answersProblem(Effect.succeed(hidden), 404);
            assert.deepInclude(hidden.json, { id: theirs.id });
          }),
        ),
    );

    it.effect("deletes a policy once, and hides it from everyone else", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const policy = yield* send(`/v1/orgs/${org}/backup-policies`, {
            method: "POST",
            cookie,
            json: { name: "nightly", tiers: {}, destination: { kind: "local" } },
          }).pipe(Effect.flatMap((sent) => decodePolicy(sent.json)));
          const path = `/v1/backup-policies/${policy.id}`;
          yield* answers(send(path, { method: "DELETE", cookie }), 204);
          const unkeyed = yield* send(path, { method: "DELETE", cookie });
          yield* answersProblem(Effect.succeed(unkeyed), 404);
          assert.deepInclude(unkeyed.json, { id: policy.id });

          const other = yield* elsewhere(send, cookie);
          yield* inviteBob(send, cookie, Access.orgScope(other.org.id), Access.OWNER_ROLE_ID);
          const bob = yield* signIn(send, "bob");
          const stranger = yield* send(path, { method: "DELETE", cookie: bob });
          yield* answersProblem(Effect.succeed(stranger), 404);
          assert.deepInclude(stranger.json, { id: policy.id });
        }),
      ),
    );
  });

  describe("backups", () => {
    it.effect("backs up on demand, lists, reads, restores and deletes a project's backups", () =>
      TestLifecycle.world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const { send, logged } = yield* harness;
            const cookie = yield* signIn(send);
            const { project, first } = yield* seed(send, cookie, org);
            const volume = yield* makeVolume(send, cookie, project.id, "world");
            yield* TestLifecycle.prepare(admin, volume.id);
            yield* TestLifecycle.mount(first.id, volume.id, "/data");
            // A backup holds its volume's lock while it runs: the manual one gets its own volume.
            const logs = yield* makeVolume(send, cookie, project.id, "logs");
            yield* TestLifecycle.prepare(admin, logs.id);

            const manual = yield* send(`/v1/volumes/${logs.id}/backups`, {
              method: "POST",
              cookie,
            });
            assert.strictEqual(manual.status, 202);
            const { operationId } = yield* decodeAccepted(manual.json);
            // The request's own line names the operation it started, and only that request's,
            // beside the id the caller got back.
            const lines = yield* logged;
            const started = yield* Effect.forEach(
              Arr.filter(lines, (line) => line.includes(operationId)),
              (line) => decodeLine(line),
              { concurrency: 1 },
            );
            assert.deepStrictEqual(started, [
              {
                event: "http.request",
                requestId: manual.headers[REQUEST_ID_HEADER],
                method: "POST",
                path: `/v1/volumes/${logs.id}/backups`,
                status: 202,
                durationMs: 0,
                operationId,
              },
            ]);
            const operation = yield* send(`/v1/operations/${operationId}`, { cookie }).pipe(
              Effect.flatMap((sent) => as(Runtime.OperationSnapshot)(sent.json)),
            );
            assert.strictEqual(operation.operation.kind, "volume.backup");

            const kept = yield* TestLifecycle.backedUp(volume.id);
            const spare = yield* TestLifecycle.backedUp(volume.id);
            const listed = yield* send(`/v1/projects/${project.id}/backups`, { cookie }).pipe(
              Effect.flatMap((sent) => as(Backups.BackupList)(sent.json)),
            );
            assert.includeMembers(
              Arr.map(listed.backups, (backup) => backup.id),
              [kept, spare],
            );
            const read = yield* send(`/v1/backups/${kept}`, { cookie }).pipe(
              Effect.flatMap((sent) => as(Backups.BackupSnapshot)(sent.json)),
            );
            assert.deepInclude(read.backup, { state: "done", kind: "manual", sizeBytes: 10 });

            yield* inviteBob(send, cookie, Access.orgScope(org));
            const bob = yield* signIn(send, "bob");
            yield* answers(send(`/v1/projects/${project.id}/backups`, { cookie: bob }), 200);
            yield* answersProblem(
              send(`/v1/backups/${kept}/restore`, { method: "POST", cookie: bob, json: {} }),
              403,
            );
            yield* answersProblem(
              send(`/v1/volumes/${volume.id}/backups`, { method: "POST", cookie: bob }),
              403,
            );
            yield* answersProblem(
              send(`/v1/backups/${spare}`, { method: "DELETE", cookie: bob }),
              403,
            );

            const restored = yield* send(`/v1/backups/${kept}/restore`, {
              method: "POST",
              cookie,
              json: { keepStopped: true },
            });
            assert.strictEqual(restored.status, 202);
            yield* decodeAccepted(restored.json);

            const deleteSpare = (who: string) =>
              send(`/v1/backups/${spare}`, { method: "DELETE", cookie: who });
            yield* answers(deleteSpare(cookie), 204);
            yield* answersProblem(send(`/v1/backups/${spare}`, { cookie }), 404);
            const stranger = yield* deleteSpare(bob);
            yield* answersProblem(Effect.succeed(stranger), 404);
            const unkeyed = yield* send(`/v1/backups/${spare}`, { method: "DELETE", cookie });
            yield* answersProblem(Effect.succeed(unkeyed), 404);
            assert.deepInclude(unkeyed.json, { id: spare });
          }),
        { helpers: quiet },
      ),
    );

    it.effect("lets a data-write role back up without reading config, gated on the engine", () =>
      TestLifecycle.world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const { project } = yield* seed(send, cookie, org);
            const volume = yield* makeVolume(send, cookie, project.id, "world");
            yield* TestLifecycle.prepare(admin, volume.id);
            const other = yield* elsewhere(send, cookie);
            const theirs = yield* makeVolume(send, cookie, other.project.id, "theirs");
            const role = yield* send(`/v1/orgs/${org}/roles`, {
              method: "POST",
              cookie,
              json: {
                name: "Archivist",
                levels: {
                  console: "none",
                  power: "none",
                  data: "write",
                  config: "none",
                  network: "none",
                  access: "none",
                  node: "none",
                },
              },
            }).pipe(Effect.flatMap((sent) => as(Access.Role)(sent.json)));
            yield* inviteBob(send, cookie, Access.projectScope(project.id), role.id);
            const bob = yield* signIn(send, "bob");
            const backUp = (id: typeof volume.id) =>
              send(`/v1/volumes/${id}/backups`, { method: "POST", cookie: bob });

            yield* answersProblem(send(`/v1/volumes/${volume.id}`, { cookie: bob }), 403);
            yield* TestLifecycle.engineDown;
            yield* answersProblem(backUp(volume.id), 503);
            yield* answersProblem(backUp(theirs.id), 404);
            yield* TestLifecycle.engineUp(false);
            yield* answersProblem(backUp(theirs.id), 404);
            yield* answers(backUp(volume.id), 202);
          }),
        { helpers: quiet },
      ),
    );
  });
});
