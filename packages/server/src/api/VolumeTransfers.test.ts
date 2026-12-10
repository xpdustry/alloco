import { Access, Backups } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answersProblem,
  as,
  elsewhere,
  harness,
  inviteBob,
  lazyBody,
  makeVolume,
  MiB,
  seed,
  signIn,
} from "./TestHttp.ts";

const quiet: TestLifecycle.Helpers = () => Effect.succeed({ exitCode: 0, logs: "" });
const ARCHIVE = new TextEncoder().encode("a world from another host");
const sized = (bytes: Uint8Array) => ({
  bytes,
  headers: { "content-length": String(bytes.byteLength) },
});

layer(TestStore.platform, { buildPerTest: true })("volume transfer routes", (it) => {
  describe("upload", () => {
    it.effect("stores an upload as a backup, for whoever may restore into the volume", () =>
      TestLifecycle.world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const { project } = yield* seed(send, cookie, org);
            const volume = yield* makeVolume(send, cookie, project.id, "world");
            yield* TestLifecycle.prepare(admin, volume.id);
            const path = `/v1/volumes/${volume.id}/uploads`;
            const stored = yield* send(path, { method: "POST", cookie, ...sized(ARCHIVE) });
            assert.strictEqual(stored.status, 201);
            const backup = yield* as(Backups.Backup)(stored.json);
            assert.deepInclude(backup, {
              kind: "uploaded",
              state: "done",
              format: "tar",
              sizeBytes: ARCHIVE.byteLength,
              includesManagedFiles: false,
            });
            assert.isNotNull(backup.expiresAt);
            // An upload is what was sent to restore: it never downloads.
            const download = yield* send(`/v1/backups/${backup.id}/archive`, { cookie });
            yield* answersProblem(Effect.succeed(download), 409);

            // A viewer may not; another organisation's volume is not found.
            yield* inviteBob(send, cookie, Access.orgScope(org));
            const bob = yield* signIn(send, "bob");
            yield* answersProblem(
              send(path, { method: "POST", cookie: bob, ...sized(ARCHIVE) }),
              403,
            );
            const other = yield* elsewhere(send, cookie);
            const theirs = yield* makeVolume(send, cookie, other.project.id, "theirs");
            yield* answersProblem(
              send(`/v1/volumes/${theirs.id}/uploads`, {
                method: "POST",
                cookie: bob,
                ...sized(ARCHIVE),
              }),
              404,
            );
          }),
        { helpers: quiet },
      ),
    );

    it.effect("refuses an archive past the volume's room with 413, before reading it", () =>
      TestLifecycle.world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const { project } = yield* seed(send, cookie, org);
            const volume = yield* makeVolume(send, cookie, project.id, "world");
            yield* TestLifecycle.prepare(admin, volume.id);
            const body = lazyBody(80 * MiB);
            const refused = yield* send(`/v1/volumes/${volume.id}/uploads`, {
              method: "POST",
              cookie,
              stream: body.stream,
              headers: { "content-length": String(80 * MiB) },
            });
            yield* answersProblem(Effect.succeed(refused), 413);
            assert.deepInclude(refused.json, {
              type: "https://alloco.dev/problems/payload-too-large",
            });
            assert.isBelow(body.pulled(), MiB);
            const unsized = yield* send(`/v1/volumes/${volume.id}/uploads`, {
              method: "POST",
              cookie,
              stream: lazyBody(1024).stream,
            });
            yield* answersProblem(Effect.succeed(unsized), 422);
            assert.deepInclude(unsized.json, { code: "length_required" });
          }),
        { helpers: quiet },
      ),
    );
  });

  describe("export", () => {
    it.effect("exports through the backups route, for whoever may back the volume up", () =>
      TestLifecycle.world(
        ({ admin, org }) =>
          Effect.gen(function* () {
            const { send } = yield* harness;
            const cookie = yield* signIn(send);
            const { project } = yield* seed(send, cookie, org);
            const volume = yield* makeVolume(send, cookie, project.id, "world");
            const exporting = `/v1/volumes/${volume.id}/backups?kind=export`;
            const fresh = yield* send(exporting, { method: "POST", cookie });
            yield* answersProblem(Effect.succeed(fresh), 409);
            assert.deepInclude(fresh.json, { code: "backup_unavailable" });
            yield* TestLifecycle.prepare(admin, volume.id);
            const started = yield* send(exporting, { method: "POST", cookie });
            assert.strictEqual(started.status, 202);
            const accepted = yield* as(Backups.BackupAccepted)(started.json);
            assert.match(accepted.backupId, /^bak_/u);

            yield* inviteBob(send, cookie, Access.orgScope(org));
            const bob = yield* signIn(send, "bob");
            yield* answersProblem(send(exporting, { method: "POST", cookie: bob }), 403);
          }),
        { helpers: quiet },
      ),
    );
  });
});
