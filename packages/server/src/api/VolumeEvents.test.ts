import { Access, Backups, type Ids, Runtime } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  as,
  bodyAs,
  inviteBob,
  makeVolume,
  MiB,
  type Send,
  signIn,
  typeOf,
  watch,
  withSeed,
} from "./TestHttp.ts";

const decodeAccepted = as(Backups.BackupAccepted);
const quiet: TestLifecycle.Helpers = () => Effect.succeed({ exitCode: 0, logs: "" });

type Live = Effect.Success<ReturnType<typeof watch>>;

/** The frames up to the first that names `needle`, which a stream must deliver soon. */
const until = Effect.fn("VolumeEvents.until")(function* (live: Live, needle: string) {
  const seen: Array<string> = [];
  while (!Str.includes(needle)(seen.at(-1) ?? "")) {
    const next = yield* live.next.pipe(Effect.timeout(Duration.seconds(10)), Effect.orDie);
    seen.push(next);
  }
  return seen;
});

const resize = Effect.fn("VolumeEvents.resize")(function* (
  send: Send,
  cookie: string,
  volume: Ids.VolumeId,
) {
  const read = yield* send
    .get(`/v1/volumes/${volume}`, cookie)
    .pipe(bodyAs(Runtime.VolumeSnapshot));
  const cap = { capBytes: read.volume.capBytes + MiB, revision: read.volume.revision };
  yield* send.patch(`/v1/volumes/${volume}/cap`, cookie, cap).pipe(bodyAs(Runtime.Volume));
});

layer(TestStore.platform, { buildPerTest: true })("volume events", (it) => {
  it.effect(
    "streams a volume's and its backups' events to whoever reaches it, and to nobody else",
    withSeed(
      function* ({ send, cookie, project, first, second }, { admin, org }) {
        const world = yield* makeVolume(send, cookie, project.id, "world");
        const shared = yield* makeVolume(send, cookie, project.id, "shared");
        for (const volume of [world, shared]) yield* TestLifecycle.prepare(admin, volume.id);
        yield* TestLifecycle.mount(first.id, world.id, "/world");
        for (const unit of [first, second]) {
          yield* TestLifecycle.mount(unit.id, shared.id, "/shared");
        }
        const invited = yield* inviteBob(
          send,
          cookie,
          Access.unitScope(first.id),
          Access.HOST_ROLE_ID,
        );
        const bob = yield* signIn(send, "bob");
        const onProject = yield* watch(
          yield* send.get(`/v1/events?scope=${Access.projectScope(project.id)}`, bob),
        );
        // The panel follows the organisation.
        const onOrg = yield* watch(
          yield* send.get(`/v1/events?scope=${Access.orgScope(org)}`, bob),
        );
        for (const live of [onProject, onOrg]) assert.strictEqual(yield* live.next, ": open");

        yield* resize(send, cookie, shared.id);
        yield* resize(send, cookie, world.id);
        for (const live of [onProject, onOrg]) {
          const seen = yield* until(live, world.id);
          assert.isFalse(
            seen.some((frame) => Str.includes(shared.id)(frame)),
            "no word of a volume they cannot list",
          );
        }

        const operations = yield* OperationRunner;
        const backUp = Effect.fn(function* (volume: Ids.VolumeId) {
          const sent = yield* send.post(`/v1/volumes/${volume}/backups`, cookie);
          const { operationId, backupId } = yield* decodeAccepted(sent.json);
          yield* Effect.orDie(operations.awaitOperation(operationId));
          return backupId;
        });
        const theirs = yield* backUp(shared.id);
        const own = yield* backUp(world.id);
        for (const live of [onProject, onOrg]) {
          const seen = yield* until(live, own);
          assert.include(seen.map(typeOf), "backup.changed");
          assert.isFalse(
            seen.some((frame) => Str.includes(theirs)(frame)),
            "nor of its backups",
          );
        }
        // Nor of one deleted: it reaches those who listed it until then, and them only.
        yield* answers(send.delete(`/v1/backups/${theirs}`, cookie), 204);
        yield* resize(send, cookie, world.id);
        for (const live of [onProject, onOrg]) {
          const seen = yield* until(live, world.id);
          assert.isFalse(seen.some((frame) => Str.includes(theirs)(frame)));
        }

        // Holding every server that uses it, they reach the shared volume: its events follow.
        yield* answers(
          send.post("/v1/memberships", cookie, {
            personId: invited.person.id,
            scope: Access.unitScope(second.id),
            roleId: Access.HOST_ROLE_ID,
          }),
          201,
        );
        yield* resize(send, cookie, shared.id);
        const again = yield* backUp(shared.id);
        for (const live of [onProject, onOrg]) {
          yield* until(live, shared.id);
          yield* until(live, again);
        }

        // Its row gone, a deleted backup still reaches whoever listed it until then.
        yield* answers(send.delete(`/v1/backups/${again}`, cookie), 204);
        for (const live of [onProject, onOrg]) {
          const seen = yield* until(live, "event: resource.deleted");
          assert.include(seen.at(-1), again);
        }

        // A session that ends closes the stream, whatever it was deciding.
        yield* TestStore.write(
          SqlClient.SqlClient.use(
            (sql) => sql`UPDATE session SET revoked_at = 1 WHERE person_id = ${invited.person.id}`,
          ),
        );
        yield* resize(send, cookie, shared.id);
        for (const live of [onProject, onOrg]) {
          assert.isFalse((yield* live.rest).some((frame) => Str.includes(shared.id)(frame)));
        }
      },
      { helpers: quiet },
    ),
  );
});
