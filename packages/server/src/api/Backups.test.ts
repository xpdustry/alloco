import { Access, Backups, Runtime } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { NO_LEVELS } from "#access/PermissionMatrix.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import { REQUEST_ID_HEADER } from "./Security.ts";
import {
  answers,
  answersProblem,
  as,
  bodyAs,
  elsewhere,
  inviteBob,
  makeVolume,
  refused,
  seed,
  signIn,
  withAdmin,
  withApi,
  withSeed,
} from "./TestHttp.ts";

const decodePolicy = as(Backups.BackupPolicy);
const decodeAccepted = as(Backups.OperationAccepted);
const decodeLine = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const quiet: TestLifecycle.Helpers = () => Effect.succeed({ exitCode: 0, logs: "" });

layer(TestStore.platform, { buildPerTest: true })("backup routes", (it) => {
  describe("policies", () => {
    it.effect(
      "creates, updates and deletes a policy with a replacement, within its organisation",
      withAdmin(function* ({ send, cookie }, { org }) {
        const base = `/v1/orgs/${org}/backup-policies`;
        const create = (name: string) =>
          send.post(base, cookie, {
            name,
            tiers: { daily: 7 },
            destination: { kind: "local" },
          });
        const made = yield* create("nightly");
        assert.strictEqual(made.status, 201);
        const nightly = yield* decodePolicy(made.json);
        const weekly = yield* create("weekly").pipe(bodyAs(Backups.BackupPolicy));
        yield* refused(create("nightly"), 409);
        yield* refused(
          send.post(base, cookie, {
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
          }),
          422,
        );

        const updated = yield* send
          .patch(`/v1/backup-policies/${nightly.id}`, cookie, {
            tiers: { daily: 3, weekly: 2 },
            revision: nightly.revision,
          })
          .pipe(bodyAs(Backups.BackupPolicy));
        assert.deepStrictEqual(updated.tiers, { daily: 3, weekly: 2 });

        yield* answers(
          send.delete(`/v1/backup-policies/${nightly.id}?replacement=${weekly.id}`, cookie),
          204,
        );
        const listed = yield* send.get(base, cookie).pipe(bodyAs(Backups.BackupPolicyList));
        assert.deepStrictEqual(
          Arr.map(listed.policies, (policy) => policy.name),
          ["weekly"],
        );

        yield* inviteBob(send, cookie, Access.orgScope(org));
        const bob = yield* signIn(send, "bob");
        yield* answersProblem(
          send.post(base, bob, { name: "mine", tiers: {}, destination: { kind: "local" } }),
          403,
        );
        const other = yield* elsewhere(send, cookie);
        const theirs = yield* send
          .post(`/v1/orgs/${other.org.id}/backup-policies`, cookie, {
            name: "theirs",
            tiers: {},
            destination: { kind: "local" },
          })
          .pipe(bodyAs(Backups.BackupPolicy));
        const hidden = yield* send.patch(`/v1/backup-policies/${theirs.id}`, bob, {
          name: "taken",
          revision: 1,
        });
        yield* answersProblem(Effect.succeed(hidden), 404);
        assert.deepInclude(hidden.json, { id: theirs.id });
      }),
    );

    it.effect(
      "deletes a policy once, and hides it from everyone else",
      withAdmin(function* ({ send, cookie }, { org }) {
        const policy = yield* send
          .post(`/v1/orgs/${org}/backup-policies`, cookie, {
            name: "nightly",
            tiers: {},
            destination: { kind: "local" },
          })
          .pipe(bodyAs(Backups.BackupPolicy));
        const path = `/v1/backup-policies/${policy.id}`;
        yield* answers(send.delete(path, cookie), 204);
        const unkeyed = yield* send.delete(path, cookie);
        yield* answersProblem(Effect.succeed(unkeyed), 404);
        assert.deepInclude(unkeyed.json, { id: policy.id });

        const other = yield* elsewhere(send, cookie);
        yield* inviteBob(send, cookie, Access.orgScope(other.org.id), Access.OWNER_ROLE_ID);
        const bob = yield* signIn(send, "bob");
        const stranger = yield* send.delete(path, bob);
        yield* answersProblem(Effect.succeed(stranger), 404);
        assert.deepInclude(stranger.json, { id: policy.id });
      }),
    );
  });

  describe("backups", () => {
    it.effect(
      "backs up on demand, lists, reads, restores and deletes a project's backups",
      withApi(
        function* ({ send, logged }, { admin, org }) {
          const cookie = yield* signIn(send);
          const { project, first } = yield* seed(send, cookie, org);
          const volume = yield* makeVolume(send, cookie, project.id, "world");
          yield* TestLifecycle.prepare(admin, volume.id);
          yield* TestLifecycle.mount(first.id, volume.id, "/data");
          // A backup holds its volume's lock while it runs: the manual one gets its own volume.
          const logs = yield* makeVolume(send, cookie, project.id, "logs");
          yield* TestLifecycle.prepare(admin, logs.id);

          const manual = yield* send.post(`/v1/volumes/${logs.id}/backups`, cookie);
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
          const operation = yield* send
            .get(`/v1/operations/${operationId}`, cookie)
            .pipe(bodyAs(Runtime.OperationSnapshot));
          assert.strictEqual(operation.operation.kind, "volume.backup");

          const kept = yield* TestLifecycle.backedUp(volume.id);
          const spare = yield* TestLifecycle.backedUp(volume.id);
          const listed = yield* send
            .get(`/v1/projects/${project.id}/backups`, cookie)
            .pipe(bodyAs(Backups.BackupList));
          assert.includeMembers(
            Arr.map(listed.backups, (backup) => backup.id),
            [kept, spare],
          );
          const read = yield* send
            .get(`/v1/backups/${kept}`, cookie)
            .pipe(bodyAs(Backups.BackupSnapshot));
          assert.deepInclude(read.backup, { state: "done", kind: "manual", sizeBytes: 10 });

          yield* inviteBob(send, cookie, Access.orgScope(org));
          const bob = yield* signIn(send, "bob");
          yield* answers(send.get(`/v1/projects/${project.id}/backups`, bob), 200);
          yield* answersProblem(send.post(`/v1/backups/${kept}/restore`, bob, {}), 403);
          yield* answersProblem(send.post(`/v1/volumes/${volume.id}/backups`, bob), 403);
          yield* answersProblem(send.delete(`/v1/backups/${spare}`, bob), 403);

          const restored = yield* send.post(`/v1/backups/${kept}/restore`, cookie, {
            keepStopped: true,
          });
          assert.strictEqual(restored.status, 202);
          yield* decodeAccepted(restored.json);

          const deleteSpare = (who: string) => send.delete(`/v1/backups/${spare}`, who);
          yield* answers(deleteSpare(cookie), 204);
          yield* answersProblem(send.get(`/v1/backups/${spare}`, cookie), 404);
          const stranger = yield* deleteSpare(bob);
          yield* answersProblem(Effect.succeed(stranger), 404);
          const unkeyed = yield* send.delete(`/v1/backups/${spare}`, cookie);
          yield* answersProblem(Effect.succeed(unkeyed), 404);
          assert.deepInclude(unkeyed.json, { id: spare });
        },
        { helpers: quiet },
      ),
    );

    it.effect(
      "lets a data-write role back up without reading config, gated on the engine",
      withSeed(
        function* ({ send, cookie, project }, { admin, org }) {
          const volume = yield* makeVolume(send, cookie, project.id, "world");
          yield* TestLifecycle.prepare(admin, volume.id);
          const other = yield* elsewhere(send, cookie);
          const theirs = yield* makeVolume(send, cookie, other.project.id, "theirs");
          const role = yield* send
            .post(`/v1/orgs/${org}/roles`, cookie, {
              name: "Archivist",
              levels: { ...NO_LEVELS, data: "write" },
            })
            .pipe(bodyAs(Access.Role));
          yield* inviteBob(send, cookie, Access.projectScope(project.id), role.id);
          const bob = yield* signIn(send, "bob");
          const backUp = (id: typeof volume.id) => send.post(`/v1/volumes/${id}/backups`, bob);

          yield* answersProblem(send.get(`/v1/volumes/${volume.id}`, bob), 403);
          yield* TestLifecycle.engineDown;
          yield* answersProblem(backUp(volume.id), 503);
          yield* answersProblem(backUp(theirs.id), 404);
          yield* TestLifecycle.engineUp(false);
          yield* answersProblem(backUp(theirs.id), 404);
          yield* answers(backUp(volume.id), 202);
        },
        { helpers: quiet },
      ),
    );
  });
});
