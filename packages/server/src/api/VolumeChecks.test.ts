import { Access, Backups, type Ids, Runtime, System } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  as,
  bodyAs,
  Created,
  inviteBob,
  makeVolume,
  PASSWORD,
  type Request,
  type Send,
  signIn,
  withSeed,
} from "./TestHttp.ts";

/** How a caller signs its requests: a session, or a token. */
type Who = Pick<Request, "cookie" | "bearer">;

interface Step {
  /** Every action the call takes: it is allowed exactly when all of them check allow. */
  readonly checks: Arr.NonEmptyReadonlyArray<Access.Check>;
  readonly path: string;
  readonly request?: Request;
}

const Refused = Schema.Struct({
  missing: Schema.Array(Access.MissingRight),
  extendUrl: Schema.optionalKey(Schema.String),
});
const decodeRefused = as(Refused);
const decodeAccepted = as(Backups.OperationAccepted);
const quiet: TestLifecycle.Helpers = () => Effect.succeed({ exitCode: 0, logs: "" });

const keyOf = (right: Access.MissingRight) =>
  right.kind === "person"
    ? "person"
    : `${right.kind === "permission" ? right.permission : "member"}@${right.scope}`;

/**
 * What a call refused on `denied` says: the first check no link would lift, or else everything
 * every one lacks, under one link.
 */
const refusalOf = (denied: ReadonlyArray<Access.CapabilityDecision>) => {
  const stuck = Arr.findFirst(denied, (decision) => decision.extendUrl === null);
  if (Option.isSome(stuck)) return { missing: stuck.value.missing, links: false };
  const all: ReadonlyArray<Access.MissingRight> = Arr.flatMap(
    denied,
    (decision) => decision.missing,
  );
  const missing = Arr.dedupeWith(all, (left, right) => keyOf(left) === keyOf(right));
  return { missing, links: true };
};

/**
 * Asks `/v1/checks` about `step`, then makes the call: allowed exactly when every check allows it,
 * and refused for what the checks say it lacks, with a link exactly when they offer one.
 */
const agrees = Effect.fn("VolumeChecks.agrees")(function* (
  send: Send,
  who: Who,
  name: string,
  step: Step,
) {
  const checked = yield* send("/v1/checks", {
    method: "POST",
    json: { checks: step.checks },
    ...who,
  }).pipe(bodyAs(Access.CheckResult));
  const denied = Arr.filter(checked.decisions, (decision) => decision.status === "deny");
  const sent = yield* send(step.path, { ...step.request, ...who });
  const label = `${name}, ${step.request?.method ?? "GET"} ${step.path}: ${sent.status}`;
  assert.strictEqual(sent.status === 403 || sent.status === 404, denied.length > 0, label);
  if (sent.status === 403) {
    const told = yield* decodeRefused(sent.json);
    const expected = refusalOf(denied);
    assert.deepStrictEqual(told.missing, expected.missing, label);
    assert.strictEqual(told.extendUrl !== undefined, expected.links, label);
  }
  if (sent.status === 202) {
    // Each locks the volume: run it to its end before the next.
    const { operationId } = yield* decodeAccepted(sent.json);
    const operations = yield* OperationRunner;
    yield* Effect.orDie(operations.awaitOperation(operationId));
  }
});

/** A backup the calls are made on, and whether it holds the project's managed files. */
interface Held {
  readonly id: Ids.BackupId;
  readonly managed: boolean;
}

/** Every volume and backup call, the ones that change or remove something last. */
const stepsOf = (volume: Runtime.Volume, held: Held): ReadonlyArray<Step> => {
  const backup = held.id;
  const onVolume: Access.Targets = { volume: volume.id };
  const onBackup: Access.Targets = {
    scope: Access.projectScope(volume.projectId),
    resource: backup,
  };
  const onProject: Access.Targets = { scope: Access.projectScope(volume.projectId) };
  const unchanged = { revision: volume.revision };
  // A backup stops or pauses each server writing to the volume, then starts it again.
  const writers = Arr.dedupe(
    Arr.filterMap(volume.mounters, (mounter) =>
      mounter.readOnly ? Result.failVoid : Result.succeed(mounter.unitId),
    ),
  );
  const restarts = Arr.map(writers, (unit): Access.Check => ({
    action: "power.restart",
    targets: { unit },
  }));
  return [
    { checks: [{ action: "volume.read", targets: onVolume }], path: `/v1/volumes/${volume.id}` },
    {
      checks: [{ action: "volume.read", targets: onVolume }],
      path: `/v1/volumes/${volume.id}/usage`,
    },
    { checks: [{ action: "backup.list", targets: onBackup }], path: `/v1/backups/${backup}` },
    {
      checks: [{ action: "volume.update", targets: onVolume }],
      path: `/v1/volumes/${volume.id}/cap`,
      request: { method: "PATCH", json: { capBytes: volume.capBytes, ...unchanged } },
    },
    {
      checks: [{ action: "volume.setBackupPolicy", targets: onVolume }],
      path: `/v1/volumes/${volume.id}/backup-policy`,
      request: { method: "PUT", json: { backupPolicyId: null, ...unchanged } },
    },
    {
      // Its managed files hold the project's secrets, in plaintext once downloaded.
      checks: [
        { action: "backup.download", targets: onBackup },
        ...(held.managed ? [{ action: "secret.reveal", targets: onProject } as const] : []),
      ],
      path: `/v1/backups/${backup}/archive`,
    },
    {
      checks: [{ action: "backup.create", targets: onVolume }, ...restarts],
      path: `/v1/volumes/${volume.id}/backups`,
      request: { method: "POST" },
    },
    {
      // Restoring managed files writes the project's settings.
      checks: [
        { action: "backup.list", targets: onBackup },
        { action: "volume.restore", targets: onVolume },
        ...(held.managed ? [{ action: "secret.reveal", targets: onProject } as const] : []),
      ],
      path: `/v1/backups/${backup}/restore`,
      request: { method: "POST", json: { keepStopped: true } },
    },
    {
      checks: [{ action: "volume.delete", targets: onVolume }],
      path: `/v1/volumes/${volume.id}?deleteBackups=true`,
      request: { method: "DELETE" },
    },
    {
      checks: [{ action: "backup.delete", targets: onBackup }],
      path: `/v1/backups/${backup}`,
      request: { method: "DELETE" },
    },
  ];
};

const mint = (send: Send, cookie: string, grants: ReadonlyArray<Access.TokenGrant>) =>
  send
    .post("/v1/me/tokens", cookie, { expiresAt: null, name: "agent", grants })
    .pipe(bodyAs(Created));

layer(TestStore.platform, { buildPerTest: true })("volume checks", (it) => {
  it.effect(
    "answers each volume and backup check as the call then does, for a server's own roles",
    withSeed(
      function* ({ send, cookie, project, first, second }, { admin }) {
        const volumeOf = Effect.fn(function* (name: string, mounters: ReadonlyArray<Ids.UnitId>) {
          const made = yield* makeVolume(send, cookie, project.id, name);
          yield* TestLifecycle.prepare(admin, made.id);
          for (const unit of mounters) yield* TestLifecycle.mount(unit, made.id, `/${name}`);
          return made.id;
        });
        const world = yield* volumeOf("world", [first.id]);
        const shared = yield* volumeOf("shared", [first.id, second.id]);
        const managed = yield* TestLifecycle.backedUp(world);
        yield* TestStore.write(
          SqlClient.SqlClient.use(
            (sql) => sql`UPDATE backup SET managed_files = 1 WHERE id = ${managed}`,
          ),
        );
        const backups: ReadonlyArray<readonly [Ids.VolumeId, Held]> = [
          [world, { id: managed, managed: true }],
          [world, { id: yield* TestLifecycle.backedUp(world), managed: false }],
          [shared, { id: yield* TestLifecycle.backedUp(shared), managed: false }],
        ];

        yield* inviteBob(send, cookie, Access.unitScope(first.id), Access.HOST_ROLE_ID);
        const bob = yield* signIn(send, "bob");
        const carol = yield* send
          .post("/v1/people", cookie, { username: "carol", password: PASSWORD })
          .pipe(bodyAs(System.Person));
        yield* answers(
          send.post("/v1/memberships", cookie, {
            personId: carol.id,
            scope: Access.unitScope(first.id),
            roleId: Access.VIEWER_ROLE_ID,
          }),
          201,
        );
        const resizes = [
          { scope: Access.unitScope(first.id), permission: "volumes.manage" as const },
        ];
        const theirs = yield* mint(send, bob, resizes);
        const ours = yield* mint(send, cookie, resizes);
        const writes = yield* mint(send, bob, [
          { scope: Access.unitScope(first.id), permission: "files.write" },
        ]);
        const callers: ReadonlyArray<readonly [string, Who]> = [
          ["a Viewer on the server", { cookie: yield* signIn(send, "carol") }],
          ["a server Host's token that resizes", { bearer: theirs.secret }],
          ["a server Host's token that writes files", { bearer: writes.secret }],
          ["a project owner's token that resizes", { bearer: ours.secret }],
          ["a Host on the server", { cookie: bob }],
        ];

        for (const [name, who] of callers) {
          for (const [id, held] of backups) {
            for (const step of stepsOf(
              (yield* send.get(`/v1/volumes/${id}`, cookie).pipe(bodyAs(Runtime.VolumeSnapshot)))
                .volume,
              held,
            )) {
              yield* agrees(send, who, name, step);
            }
          }
        }
        // Reading a volume asks for its one server, with a link, of a server's owner as of the
        // project's: never for the project the server's owner cannot give.
        for (const token of [theirs, ours]) {
          const read = yield* send(`/v1/volumes/${world}`, { bearer: token.secret });
          assert.strictEqual(read.status, 403);
          const told = yield* decodeRefused(read.json);
          assert.deepStrictEqual(told.missing, [
            { kind: "permission", permission: "settings.read", scope: Access.unitScope(first.id) },
          ]);
          assert.isDefined(told.extendUrl);
        }
        // The Host deleted the backups of their own volume, and no other.
        for (const [id, held] of backups) {
          const read = yield* send.get(`/v1/backups/${held.id}`, cookie);
          assert.strictEqual(read.status, id === world ? 404 : 200);
        }
      },
      { helpers: quiet },
    ),
  );
});
