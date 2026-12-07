import { Access, Backups, Errors, Runtime } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ADMIN } from "#access/TestAccess.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answersProblem,
  as,
  elsewhere,
  harness,
  inviteBob,
  makeVolume,
  MiB,
  refused,
  seed,
  type Send,
  signIn,
} from "./TestHttp.ts";

const decodeVolume = as(Runtime.Volume);
const decodeConflict = as(
  Schema.Struct({ code: Errors.ConflictCode, capacity: Schema.Array(Errors.Capacity) }),
);

const policyIn = (send: Send, cookie: string, org: string, name: string) =>
  send(`/v1/orgs/${org}/backup-policies`, {
    method: "POST",
    cookie,
    json: { name, tiers: { daily: 7 }, destination: { kind: "local" } },
  }).pipe(Effect.flatMap((sent) => as(Backups.BackupPolicy)(sent.json)));

layer(TestStore.platform, { buildPerTest: true })("volume routes", (it) => {
  describe("PUT /v1/volumes/:volumeId/backup-policy", () => {
    it.effect("attaches one of the organisation's policies, once per key, and detaches it", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project } = yield* seed(send, cookie, org);
          const volume = yield* makeVolume(send, cookie, project.id, "world");
          assert.isNull(volume.backupPolicyId);
          const nightly = yield* policyIn(send, cookie, org, "nightly");
          const attach = (json: unknown) =>
            send(`/v1/volumes/${volume.id}/backup-policy`, { method: "PUT", cookie, json });

          const attached = yield* attach({
            backupPolicyId: nightly.id,
            revision: volume.revision,
          }).pipe(Effect.flatMap((sent) => decodeVolume(sent.json)));
          assert.strictEqual(attached.backupPolicyId, nightly.id);
          assert.strictEqual(attached.revision, volume.revision + 1);
          const again = yield* attach({
            backupPolicyId: nightly.id,
            revision: volume.revision,
          }).pipe(Effect.flatMap((sent) => decodeVolume(sent.json)));
          assert.strictEqual(again.revision, attached.revision);

          const stale = yield* refused(
            attach({ backupPolicyId: null, revision: volume.revision }),
            409,
          );
          assert.strictEqual(stale.code, "stale_revision");

          const other = yield* elsewhere(send, cookie);
          const theirs = yield* policyIn(send, cookie, other.org.id, "theirs");
          yield* answersProblem(
            attach({ backupPolicyId: theirs.id, revision: attached.revision }),
            404,
          );

          const read = yield* send(`/v1/volumes/${volume.id}`, { cookie }).pipe(
            Effect.flatMap((sent) => as(Runtime.VolumeSnapshot)(sent.json)),
          );
          assert.strictEqual(read.volume.backupPolicyId, nightly.id);

          const detached = yield* attach({
            backupPolicyId: null,
            revision: attached.revision,
          }).pipe(Effect.flatMap((sent) => decodeVolume(sent.json)));
          assert.isNull(detached.backupPolicyId);
        }),
      ),
    );

    it.effect("takes Data full on the project", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project } = yield* seed(send, cookie, org);
          const volume = yield* makeVolume(send, cookie, project.id, "world");
          const nightly = yield* policyIn(send, cookie, org, "nightly");
          yield* inviteBob(send, cookie, Access.orgScope(org), Access.OPERATOR_ROLE_ID);
          const bob = yield* signIn(send, "bob");
          yield* answersProblem(
            send(`/v1/volumes/${volume.id}/backup-policy`, {
              method: "PUT",
              cookie: bob,
              json: { backupPolicyId: nightly.id, revision: 1 },
            }),
            403,
          );
        }),
      ),
    );
  });

  describe("capacity refusals", () => {
    it.effect("name the resource, what was asked and what is left", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project } = yield* seed(send, cookie, org);
          const budget = ADMIN.budget.diskMiB * MiB;
          const over = yield* send(`/v1/projects/${project.id}/volumes`, {
            method: "POST",
            cookie,
            json: { name: "huge", capBytes: budget + MiB, ownerUid: 1000, ownerGid: 1000 },
          });
          assert.strictEqual(over.status, 409);
          const conflict = yield* decodeConflict(over.json);
          assert.strictEqual(conflict.code, "budget_exceeded");
          assert.deepStrictEqual(conflict.capacity, [
            { resource: "disk", requested: budget + MiB, available: budget, limit: budget },
          ]);
        }),
      ),
    );
  });
});
