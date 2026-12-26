import { Access, Backups } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as TestStore from "#store/TestStore.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import {
  answersProblem,
  as,
  elsewhere,
  inviteBob,
  jsonText,
  lazyBody,
  makeVolume,
  MiB,
  signIn,
  withSeed,
} from "./TestHttp.ts";

const quiet: TestLifecycle.Helpers = () => Effect.succeed({ exitCode: 0, logs: "" });
const ARCHIVE = new TextEncoder().encode("a world from another host");
const sized = (bytes: Uint8Array) => ({
  bytes,
  headers: { "content-length": String(bytes.byteLength) },
});

layer(TestStore.platform, { buildPerTest: true })("volume transfer routes", (it) => {
  describe("upload", () => {
    it.effect(
      "stores an upload as a backup, for whoever may restore into the volume",
      withSeed(
        function* ({ send, cookie, project }, { admin, org }) {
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
            saveUnconfirmed: false,
          });
          assert.isNotNull(backup.expiresAt);
          // An upload is what was sent to restore: it never downloads.
          const download = yield* send.get(`/v1/backups/${backup.id}/archive`, cookie);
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
        },
        { helpers: quiet },
      ),
    );

    it.effect(
      "requires the declared upload length to match the stream and Content-Length",
      withSeed(
        function* ({ send, cookie, project }, { admin }) {
          const volume = yield* makeVolume(send, cookie, project.id, "world");
          yield* TestLifecycle.prepare(admin, volume.id);
          const upload = (length: string, contentLength?: string) =>
            send(`/v1/volumes/${volume.id}/uploads`, {
              method: "POST",
              cookie,
              stream: lazyBody(1024, 512).stream,
              headers: {
                "x-upload-length": length,
                ...(contentLength === undefined ? {} : { "content-length": contentLength }),
              },
            });
          yield* answersProblem(upload("1023"), 413);
          yield* answersProblem(upload("1025"), 409);
          yield* answersProblem(upload("1024", "1023"), 422);
          yield* answersProblem(upload("-1"), 400);
          assert.strictEqual((yield* upload("1024", "1024")).status, 201);
        },
        { helpers: quiet },
      ),
    );

    it.effect(
      "says another server uses the volume, never which one the uploader cannot see",
      withSeed(
        function* ({ send, cookie, project, first, second }, { admin }) {
          const volume = yield* makeVolume(send, cookie, project.id, "world");
          yield* TestLifecycle.prepare(admin, volume.id);
          yield* TestLifecycle.mount(first.id, volume.id, "/data");
          yield* TestLifecycle.mount(second.id, volume.id, "/data");
          yield* inviteBob(send, cookie, Access.unitScope(second.id), Access.OWNER_ROLE_ID);
          const bob = yield* signIn(send, "bob");
          const refused = yield* send(`/v1/volumes/${volume.id}/uploads`, {
            method: "POST",
            cookie: bob,
            ...sized(ARCHIVE),
          });
          yield* answersProblem(Effect.succeed(refused), 403);
          const said = yield* jsonText(refused.json);
          assert.include(said, "Another server uses this volume.");
          assert.notInclude(said, first.id);
        },
        { helpers: quiet },
      ),
    );

    it.effect(
      "refuses an archive past the volume's room with 413, before reading it",
      withSeed(
        function* ({ send, cookie, project }, { admin }) {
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
        },
        { helpers: quiet },
      ),
    );
  });

  describe("export", () => {
    it.effect(
      "exports through the backups route, for whoever may back the volume up",
      withSeed(
        function* ({ send, cookie, project }, { admin, org }) {
          const volume = yield* makeVolume(send, cookie, project.id, "world");
          const exporting = `/v1/volumes/${volume.id}/backups?kind=export`;
          const fresh = yield* send.post(exporting, cookie);
          yield* answersProblem(Effect.succeed(fresh), 409);
          assert.deepInclude(fresh.json, { code: "backup_unavailable" });
          yield* TestLifecycle.prepare(admin, volume.id);
          const started = yield* send.post(exporting, cookie);
          assert.strictEqual(started.status, 202);
          const accepted = yield* as(Backups.BackupAccepted)(started.json);
          assert.match(accepted.backupId, /^bak_/u);

          yield* inviteBob(send, cookie, Access.orgScope(org));
          const bob = yield* signIn(send, "bob");
          yield* answersProblem(send.post(exporting, bob), 403);
        },
        { helpers: quiet },
      ),
    );
  });
});
