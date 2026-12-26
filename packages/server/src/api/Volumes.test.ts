import { Access, Backups, Errors, Runtime } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { ADMIN } from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answersProblem,
  as,
  bodyAs,
  elsewhere,
  inviteBob,
  makeVolume,
  MiB,
  refused,
  type Send,
  signIn,
  withSeed,
} from "./TestHttp.ts";

const decodeConflict = as(
  Schema.Struct({ code: Errors.ConflictCode, capacity: Schema.Array(Errors.Capacity) }),
);

const policyIn = (send: Send, cookie: string, org: string, name: string) =>
  send
    .post(`/v1/orgs/${org}/backup-policies`, cookie, {
      name,
      tiers: { daily: 7 },
      destination: { kind: "local" },
    })
    .pipe(bodyAs(Backups.BackupPolicy));

layer(TestStore.platform, { buildPerTest: true })("volume routes", (it) => {
  describe("PUT /v1/volumes/:volumeId/backup-policy", () => {
    it.effect(
      "attaches one of the organisation's policies, once per key, and detaches it",
      withSeed(function* ({ send, cookie, project }, { org }) {
        const volume = yield* makeVolume(send, cookie, project.id, "world");
        assert.isNull(volume.backupPolicyId);
        const nightly = yield* policyIn(send, cookie, org, "nightly");
        const attach = (json: unknown) =>
          send.put(`/v1/volumes/${volume.id}/backup-policy`, cookie, json);

        const attached = yield* attach({
          backupPolicyId: nightly.id,
          revision: volume.revision,
        }).pipe(bodyAs(Runtime.Volume));
        assert.strictEqual(attached.backupPolicyId, nightly.id);
        assert.strictEqual(attached.revision, volume.revision + 1);
        const again = yield* attach({
          backupPolicyId: nightly.id,
          revision: volume.revision,
        }).pipe(bodyAs(Runtime.Volume));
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

        const read = yield* send
          .get(`/v1/volumes/${volume.id}`, cookie)
          .pipe(bodyAs(Runtime.VolumeSnapshot));
        assert.strictEqual(read.volume.backupPolicyId, nightly.id);

        const detached = yield* attach({
          backupPolicyId: null,
          revision: attached.revision,
        }).pipe(bodyAs(Runtime.Volume));
        assert.isNull(detached.backupPolicyId);
      }),
    );

    it.effect(
      "records why a volume has no policy until one is attached",
      withSeed(function* ({ send, cookie, project }, { org }) {
        const volume = yield* makeVolume(send, cookie, project.id, "cache");
        assert.isNull(volume.backupsSkipped);
        const nightly = yield* policyIn(send, cookie, org, "nightly");
        const save = (json: Partial<Runtime.VolumeBackupPolicyUpdate>) =>
          send.put(`/v1/volumes/${volume.id}/backup-policy`, cookie, json);
        const saved = (json: Partial<Runtime.VolumeBackupPolicyUpdate>) =>
          save(json).pipe(bodyAs(Runtime.Volume));

        yield* answersProblem(
          save({
            backupPolicyId: nightly.id,
            backupsSkipped: "elsewhere",
            revision: volume.revision,
          }),
          400,
        );
        const marked = yield* saved({
          backupPolicyId: null,
          backupsSkipped: "not_needed",
          revision: volume.revision,
        });
        assert.strictEqual(marked.backupsSkipped, "not_needed");
        const copied = yield* saved({
          backupPolicyId: null,
          backupsSkipped: "elsewhere",
          revision: marked.revision,
        });
        assert.strictEqual(copied.backupsSkipped, "elsewhere");
        const untouched = yield* saved({ backupPolicyId: null, revision: copied.revision });
        assert.deepStrictEqual(untouched, copied);
        const attached = yield* saved({ backupPolicyId: nightly.id, revision: copied.revision });
        assert.isNull(attached.backupsSkipped);
        const detached = yield* saved({ backupPolicyId: null, revision: attached.revision });
        assert.isNull(detached.backupsSkipped);
      }),
    );

    it.effect(
      "takes volumes.delete on the project",
      withSeed(function* ({ send, cookie, project }, { org }) {
        const volume = yield* makeVolume(send, cookie, project.id, "world");
        const nightly = yield* policyIn(send, cookie, org, "nightly");
        yield* inviteBob(send, cookie, Access.orgScope(org), Access.OPERATOR_ROLE_ID);
        const bob = yield* signIn(send, "bob");
        yield* answersProblem(
          send.put(`/v1/volumes/${volume.id}/backup-policy`, bob, {
            backupPolicyId: nightly.id,
            revision: 1,
          }),
          403,
        );
      }),
    );
  });

  describe("capacity refusals", () => {
    it.effect(
      "name the resource, what was asked and what is left",
      withSeed(function* ({ send, cookie, project }) {
        const budget = ADMIN.budget.diskMiB * MiB;
        const over = yield* send.post(`/v1/projects/${project.id}/volumes`, cookie, {
          name: "huge",
          capBytes: budget + MiB,
          ownerUid: 1000,
          ownerGid: 1000,
        });
        assert.strictEqual(over.status, 409);
        const conflict = yield* decodeConflict(over.json);
        assert.strictEqual(conflict.code, "budget_exceeded");
        assert.deepStrictEqual(conflict.capacity, [
          { resource: "disk", requested: budget + MiB, available: budget, limit: budget },
        ]);
      }),
    );
  });
});
