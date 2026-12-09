import { Access, Files } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  as,
  Created,
  done,
  elsewhere,
  harness,
  inviteBob,
  jsonText,
  lazyBody,
  MiB,
  makeVolume,
  refused,
  refusedLater,
  seed,
  signIn,
} from "./TestHttp.ts";

const encoder = new TextEncoder();
/** A save that replaces whatever is there, as a caller that means to says. */
const ANY = { "if-match": "*" };
const decoder = new TextDecoder();

/** Every helper command succeeds, except for `broken`. */
const helpers: TestLifecycle.Helpers = (body) => {
  const command = Arr.join(body.Cmd ?? [], " ");
  return Effect.succeed(
    command.includes("broken")
      ? { exitCode: 1, logs: "tar: broken.tar: Cannot open\n" }
      : { exitCode: 0, logs: "" },
  );
};

const expectOnHost = (path: string, expected: string) =>
  Effect.map(TestLifecycle.onHost(path), (found) => assert.strictEqual(found, expected));

/** A unit mounting a 64 MiB volume at `/data`, its directory on the host. */
const mounted = Effect.fn("FilesTest.mounted")(function* (world: TestLifecycle.World) {
  const http = yield* harness;
  const cookie = yield* signIn(http.send);
  const { project, first } = yield* seed(http.send, cookie, world.org);
  const volume = yield* makeVolume(http.send, cookie, project.id, "data");
  yield* TestLifecycle.prepare(world.admin, volume.id);
  const directory = yield* TestLifecycle.mount(first.id, volume.id, "/data");
  return { ...http, cookie, unit: first, directory, base: `/v1/units/${first.id}` };
});

layer(TestStore.platform, { buildPerTest: true })("files routes", (it) => {
  describe("files", () => {
    it.effect("writes and reads raw bytes with the mode, lists modes as octal strings", () =>
      TestLifecycle.world(
        (world) =>
          Effect.gen(function* () {
            const { send, cookie, base, directory } = yield* mounted(world);
            const file = `${base}/files/content?path=/data/server.properties`;
            yield* answers(
              send(file, { method: "PUT", cookie, bytes: encoder.encode("motd=hi"), headers: ANY }),
              200,
            );
            yield* expectOnHost(`${directory}/server.properties`, "motd=hi");
            const clash = yield* refused(
              send(`${file}&createOnly=true`, { method: "PUT", cookie, bytes: new Uint8Array() }),
              409,
            );
            assert.strictEqual(clash.code, "already_exists");
            yield* expectOnHost(`${directory}/server.properties`, "motd=hi");
            yield* answers(
              send(`${base}/files/content?path=/data/fresh.txt&createOnly=true`, {
                method: "PUT",
                cookie,
                bytes: new Uint8Array(),
              }),
              200,
            );
            yield* expectOnHost(`${directory}/fresh.txt`, "");
            const read = yield* send(file, { cookie });
            assert.strictEqual(read.status, 200);
            assert.strictEqual(read.headers["content-type"], "application/octet-stream");
            assert.strictEqual(read.headers[Files.FILE_MODE_HEADER], "0644");
            assert.strictEqual(decoder.decode(read.bytes), "motd=hi");
            yield* answers(
              send(`${base}/files/mkdir`, {
                method: "POST",
                cookie,
                json: { path: "/data/world" },
              }),
              204,
            );

            const listing = yield* send(`${base}/files?path=/data`, { cookie }).pipe(
              Effect.flatMap((sent) => as(Files.FileListing)(sent.json)),
            );
            assert.deepStrictEqual(
              Arr.map(listing.entries, (entry) => [entry.name, entry.type, entry.mode]),
              [
                ["fresh.txt", "file", "0644"],
                ["server.properties", "file", "0644"],
                ["world", "directory", "0755"],
              ],
            );
            const raw = yield* send(`${base}/files?path=/data`, { cookie });
            const text = yield* jsonText(raw.json);
            assert.include(text, '"mode":"0644"');
            assert.include(text, '"modifiedAt":"1970-01-01T00:00:00.000Z"');

            const missing = yield* send(`${base}/files/content?path=/data/nope`, { cookie });
            yield* answersProblem(Effect.succeed(missing), 404);
            assert.deepInclude(missing.json, { id: "/data/nope" });
            yield* refused(send(`${base}/files?path=/etc`, { cookie }), 422);
          }),
        { helpers },
      ),
    );

    it.effect("saves only over the version it read, and says when another save came first", () =>
      TestLifecycle.world(
        (world) =>
          Effect.gen(function* () {
            const { send, cookie, base, directory } = yield* mounted(world);
            const file = `${base}/files/content?path=/data/ops.json`;
            const put = (text: string, headers: Readonly<Record<string, string>> = {}) =>
              send(file, { method: "PUT", cookie, bytes: encoder.encode(text), headers });
            const versionOf = Effect.map(send(file, { cookie }), (read) => {
              assert.strictEqual(read.status, 200);
              const version = read.headers[Files.FILE_VERSION_HEADER];
              assert.match(version ?? "", /^"[0-9a-f]{64}"$/u);
              return version ?? "";
            });

            const unseen = yield* refused(put("[]"), 422);
            assert.strictEqual(unseen.code, "version_required");
            yield* answers(put('["ada"]', ANY), 200);

            // Two editors read the same bytes; the first save wins, the second is told.
            const a = yield* versionOf;
            const b = yield* versionOf;
            assert.strictEqual(a, b);
            // The save names the version it left, the one a read now names.
            const saved = yield* put('["ada","bob"]', { "if-match": b }).pipe(
              Effect.flatMap((sent) => as(Files.FileSaved)(sent.json)),
            );
            const stale = yield* refused(put('["ada","cy"]', { "if-match": a }), 409);
            assert.strictEqual(stale.code, "stale_revision");
            yield* expectOnHost(`${directory}/ops.json`, '["ada","bob"]');

            // Read again, then save over what is there now.
            const fresh = yield* versionOf;
            assert.strictEqual(fresh, saved.version);
            assert.notStrictEqual(fresh, a);
            yield* answers(put('["ada","bob","cy"]', { "if-match": fresh }), 200);
            yield* expectOnHost(`${directory}/ops.json`, '["ada","bob","cy"]');

            // The same bytes written back are the same version: only content counts.
            yield* answers(put('["ada"]', ANY), 200);
            const again = yield* versionOf;
            assert.strictEqual(again, a);

            // The game server rewrote it in place: whoever changed the bytes, the save is refused.
            yield* TestLifecycle.writeFile(`${directory}/ops.json`, '["root"]');
            const outside = yield* refused(put("[]", { "if-match": a }), 409);
            assert.strictEqual(outside.code, "stale_revision");
            yield* expectOnHost(`${directory}/ops.json`, '["root"]');

            // A file gone since the read is not silently recreated.
            yield* TestLifecycle.removeOnHost(`${directory}/ops.json`);
            const gone = yield* refused(put("[]", { "if-match": a }), 409);
            assert.strictEqual(gone.code, "stale_revision");
            assert.include(gone.detail, "was removed");
            const left = yield* TestLifecycle.onHost(`${directory}/ops.json`);
            assert.isUndefined(left);
          }),
        { helpers },
      ),
    );

    it.effect("makes, renames, deletes, extracts and compresses through the helper", () =>
      TestLifecycle.world(
        (world) =>
          Effect.gen(function* () {
            const { send, cookie, base, directory } = yield* mounted(world);
            const post = (action: string, json: unknown) =>
              send(`${base}/files/${action}`, { method: "POST", cookie, json });
            yield* answers(post("mkdir", { path: "/data/world" }), 204);
            yield* expectOnHost(`${directory}/world`, "directory");
            yield* done(send, cookie, post("rename", { from: "/data/a.txt", to: "/data/b.txt" }));
            yield* done(send, cookie, post("delete", { path: "/data/b.txt" }));
            const extracting = post("extract", {
              archive: "/data/a.tar",
              into: "/data",
              replace: true,
            });
            yield* done(send, cookie, extracting);
            yield* done(
              send,
              cookie,
              post("compress", {
                source: "/data/world",
                archive: "/data/b.tar.gz",
                replace: false,
              }),
            );
            const failed = yield* refusedLater(
              send,
              cookie,
              post("extract", { archive: "/data/broken.tar", into: "/data", replace: true }),
            );
            assert.deepInclude(failed, { status: 422, code: "files_command_failed" });
          }),
        { helpers },
      ),
    );
    it.effect("refuses a reading token a file change until its grants reach Data write", () =>
      TestLifecycle.world(
        (world) =>
          Effect.gen(function* () {
            const { send, cookie, base } = yield* mounted(world);
            const viewer = { scope: Access.orgScope(world.org), roleId: Access.VIEWER_ROLE_ID };
            const minted = yield* send("/v1/me/tokens", {
              method: "POST",
              cookie,
              json: { name: "agent", grants: [viewer] },
            }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
            const post = (action: string, json: unknown) =>
              send(`${base}/files/${action}`, { method: "POST", bearer: minted.secret, json });
            const denied = yield* post("mkdir", { path: "/data/world" });
            yield* answersProblem(Effect.succeed(denied), 403);
            const { missing } = yield* as(
              Schema.Struct({ missing: Schema.Array(Access.MissingRight) }),
            )(denied.json);
            assert.isTrue(
              missing.some(
                (right) =>
                  right.kind === "level" && right.category === "data" && right.level === "write",
              ),
            );
            yield* answers(
              send(`/v1/me/tokens/${minted.token.id}`, {
                method: "PATCH",
                cookie,
                json: {
                  grants: [
                    viewer,
                    { scope: Access.orgScope(world.org), category: "data", level: "write" },
                  ],
                },
              }),
              200,
            );
            yield* answers(post("mkdir", { path: "/data/world" }), 204);
            yield* done(send, cookie, post("delete", { path: "/data/a.txt" }));
          }),
        { helpers },
      ),
    );
  });

  describe("roots", () => {
    it.effect("names the volumes to a role that may read the files but not the configuration", () =>
      TestLifecycle.world(
        (world) =>
          Effect.gen(function* () {
            const { send, cookie, base, unit } = yield* mounted(world);
            const role = yield* send(`/v1/orgs/${world.org}/roles`, {
              method: "POST",
              cookie,
              json: {
                name: "Data steward",
                levels: {
                  console: "none",
                  power: "read",
                  data: "write",
                  config: "none",
                  network: "none",
                  access: "none",
                  node: "none",
                },
              },
            }).pipe(Effect.flatMap((sent) => as(Access.Role)(sent.json)));
            yield* inviteBob(send, cookie, Access.orgScope(world.org), role.id);
            const bob = yield* signIn(send, "bob");

            // The configuration, mounts and all, stays hidden...
            yield* send(`/v1/units/${unit.id}`, { cookie: bob }).pipe(
              Effect.flatMap((sent) =>
                as(Schema.Struct({ unit: Schema.Struct({ config: Schema.Null }) }))(sent.json),
              ),
            );
            // ...yet the volumes the files live on are named, as the owner sees them.
            const roots = yield* send(`${base}/files/roots`, { cookie: bob }).pipe(
              Effect.flatMap((sent) => as(Files.FileRoots)(sent.json)),
            );
            const owners = yield* send(`${base}/files/roots`, { cookie }).pipe(
              Effect.flatMap((sent) => as(Files.FileRoots)(sent.json)),
            );
            assert.deepStrictEqual(
              Arr.map(roots.mounts, (mount) => [mount.target, mount.volumeName, mount.readOnly]),
              [["/data", "data", false]],
            );
            assert.deepStrictEqual(roots, owners);
            yield* answers(send(`${base}/files?path=/data`, { cookie: bob }), 200);
          }),
        { helpers },
      ),
    );
  });

  describe("symlinks", () => {
    it.effect("refuses a path through a symlink as 422, naming only the container path", () =>
      TestLifecycle.world(
        (world) =>
          Effect.gen(function* () {
            const { send, cookie, base, directory } = yield* mounted(world);
            yield* TestLifecycle.symlink(`${directory}/escape`, "/etc");
            const calls = [
              send(`${base}/files/content?path=/data/escape`, { cookie }),
              send(`${base}/files/content?path=/data/escape/passwd`, {
                method: "PUT",
                cookie,
                bytes: encoder.encode("root::0:0::/:/bin/sh"),
                headers: ANY,
              }),
              send(`${base}/files/mkdir`, {
                method: "POST",
                cookie,
                json: { path: "/data/escape/inside" },
              }),
            ];
            for (const call of calls) {
              const refusal = yield* refused(call, 422);
              assert.strictEqual(refusal.code, "path_refused");
              assert.include(refusal.detail, "symbolic link");
              assert.notInclude(refusal.detail, directory);
              assert.notInclude(refusal.detail, "/srv/");
            }

            // A parent swapped for a symlink before upload completion is refused as 422, not 500.
            yield* answers(
              send(`${base}/files/mkdir`, {
                method: "POST",
                cookie,
                json: { path: "/data/staged" },
              }),
              204,
            );
            const upload = yield* send(`${base}/uploads`, {
              method: "POST",
              cookie,
              json: { path: "/data/staged/out.bin", totalBytes: 2, ifMatch: null },
            }).pipe(Effect.flatMap((sent) => as(Files.Upload)(sent.json)));
            yield* answers(
              send(`/v1/uploads/${upload.id}/chunks?offset=0`, {
                method: "PUT",
                cookie,
                bytes: encoder.encode("hi"),
              }),
              200,
            );
            yield* TestLifecycle.symlink(`${directory}/staged`, "/etc");
            const completed = yield* refusedLater(
              send,
              cookie,
              send(`/v1/uploads/${upload.id}/complete`, { method: "POST", cookie }),
            );
            assert.deepInclude(completed, { status: 422, code: "path_refused" });
            assert.include(completed.detail, "/data/staged/out.bin");
            assert.notInclude(completed.detail, directory);
          }),
        { helpers },
      ),
    );
  });

  describe("body limits", () => {
    it.effect("answers 413 once a file or chunk body passes 8 MiB, without reading it all", () =>
      TestLifecycle.world(
        (world) =>
          Effect.gen(function* () {
            const { send, cookie, base, directory } = yield* mounted(world);
            const file = `${base}/files/content?path=/data/big.bin`;
            const huge = lazyBody(64 * MiB);
            yield* answersProblem(
              send(file, { method: "PUT", cookie, stream: huge.stream, headers: ANY }),
              413,
            );
            assert.isBelow(huge.pulled(), 9 * MiB);
            yield* answersProblem(
              send(file, {
                method: "PUT",
                cookie,
                bytes: new Uint8Array(8 * MiB + 1),
                headers: ANY,
              }),
              413,
            );
            const landed = yield* TestLifecycle.onHost(`${directory}/big.bin`);
            assert.isUndefined(landed);
            yield* answersProblem(
              send(`${base}/files/content/?path=/data/big.bin`, {
                method: "PUT",
                cookie,
                bytes: new Uint8Array(8 * MiB + 1),
                headers: ANY,
              }),
              413,
            );
            yield* answers(
              send(file, { method: "PUT", cookie, bytes: new Uint8Array(8 * MiB), headers: ANY }),
              200,
            );

            const upload = yield* send(`${base}/uploads`, {
              method: "POST",
              cookie,
              json: { path: "/data/up.bin", totalBytes: 32 * MiB, ifMatch: null },
            }).pipe(Effect.flatMap((sent) => as(Files.Upload)(sent.json)));
            const chunk = lazyBody(32 * MiB);
            yield* answersProblem(
              send(`/v1/uploads/${upload.id}/chunks?offset=0`, {
                method: "PUT",
                cookie,
                stream: chunk.stream,
              }),
              413,
            );
            assert.isBelow(chunk.pulled(), 9 * MiB);
            yield* answersProblem(
              send(`/v1/uploads/${upload.id}/chunks/?offset=0`, {
                method: "PUT",
                cookie,
                bytes: new Uint8Array(8 * MiB + 1),
              }),
              413,
            );
          }),
        { helpers },
      ),
    );
  });

  describe("downloads", () => {
    it.effect("streams a file past the 8 MiB the editor reads, as an attachment", () =>
      TestLifecycle.world(
        (world) =>
          Effect.gen(function* () {
            const { send, cookie, base, directory } = yield* mounted(world);
            const big = new Uint8Array(12 * MiB).map((_, index) => index % 251);
            yield* TestLifecycle.writeFile(`${directory}/région 1.mca`, big);
            const path = encodeURIComponent("/data/région 1.mca");
            const tooBig = yield* refused(
              send(`${base}/files/content?path=${path}`, { cookie }),
              422,
            );
            assert.strictEqual(tooBig.code, "path_refused");
            const got = yield* send(`${base}/files/download?path=${path}`, { cookie });
            assert.strictEqual(got.status, 200);
            const body = got.response.body;
            if (body._tag !== "Stream") return assert.fail(`a ${body._tag} body, not a stream`);
            assert.strictEqual(body.contentType, "application/octet-stream");
            assert.strictEqual(body.contentLength, 12 * MiB);
            assert.strictEqual(
              got.headers["content-disposition"],
              "attachment; filename=\"r_gion 1.mca\"; filename*=UTF-8''r%C3%A9gion%201.mca",
            );
            assert.strictEqual(got.headers["cache-control"], "no-store");
            const chunks = yield* Stream.runCollect(Stream.orDie(body.stream));
            assert.isTrue(Buffer.concat(chunks).equals(Buffer.from(big)));

            yield* answersProblem(send(`${base}/files/download?path=/data/nope`, { cookie }), 404);
            yield* answers(
              send(`${base}/files/mkdir`, {
                method: "POST",
                cookie,
                json: { path: "/data/world" },
              }),
              204,
            );
            const folder = yield* refused(
              send(`${base}/files/download?path=/data/world`, { cookie }),
              422,
            );
            assert.strictEqual(folder.code, "path_refused");
          }),
        { helpers },
      ),
    );

    it.effect("keeps a download from whoever may not read the unit's files", () =>
      TestLifecycle.world(
        (world) =>
          Effect.gen(function* () {
            const { send, cookie, base, directory, unit } = yield* mounted(world);
            yield* TestLifecycle.writeFile(`${directory}/secret.txt`, "hidden");
            const anonymous = yield* send(`${base}/files/download?path=/data/secret.txt`, {});
            assert.strictEqual(anonymous.status, 401);
            const other = yield* elsewhere(send, cookie);
            yield* inviteBob(send, cookie, Access.orgScope(other.org.id));
            const bob = yield* signIn(send, "bob");
            const foreign = yield* send(`${base}/files/download?path=/data/secret.txt`, {
              cookie: bob,
            });
            yield* answersProblem(Effect.succeed(foreign), 404);
            assert.deepInclude(foreign.json, { id: unit.id });
          }),
        { helpers },
      ),
    );
  });

  describe("archives", () => {
    it.effect("packs over an archive already there only when asked to replace it", () =>
      TestLifecycle.world(
        (world) =>
          Effect.gen(function* () {
            const { send, cookie, base, directory } = yield* mounted(world);
            yield* TestLifecycle.writeFile(`${directory}/world.tar.gz`, "theirs");
            const pack = (over: Readonly<Record<string, unknown>>) =>
              send(`${base}/files/compress`, {
                method: "POST",
                cookie,
                json: {
                  source: "/data/server.properties",
                  archive: "/data/world.tar.gz",
                  replace: false,
                  ...over,
                },
              });
            const there = yield* refused(pack({}), 409);
            assert.strictEqual(there.code, "already_exists");
            yield* expectOnHost(`${directory}/world.tar.gz`, "theirs");
            const asked = yield* pack({ replace: true });
            assert.notStrictEqual(asked.status, 409);
          }),
        { helpers },
      ),
    );
  });

  describe("uploads", () => {
    it.effect("lands only over what it was created over, checked again when it completes", () =>
      TestLifecycle.world(
        (world) =>
          Effect.gen(function* () {
            const { send, cookie, base, directory } = yield* mounted(world);
            const start = (path: string, over: Readonly<Record<string, unknown>>) =>
              send(`${base}/uploads`, {
                method: "POST",
                cookie,
                json: { path, totalBytes: 3, ...over },
              });
            const land = Effect.fn("FilesTest.land")(function* (
              path: string,
              over: Readonly<Record<string, unknown>>,
            ) {
              const upload = yield* start(path, over).pipe(
                Effect.flatMap((sent) => as(Files.Upload)(sent.json)),
              );
              yield* answers(
                send(`/v1/uploads/${upload.id}/chunks?offset=0`, {
                  method: "PUT",
                  cookie,
                  bytes: encoder.encode("new"),
                }),
                200,
              );
              return `/v1/uploads/${upload.id}/complete`;
            });
            const complete = (url: string) => send(url, { method: "POST", cookie });

            // One that does not say what it lands over is never taken.
            yield* answersProblem(start("/data/a.bin", {}), 400);

            // A file that appeared after the upload began is never replaced by a create.
            const created = yield* land("/data/a.bin", { ifMatch: null });
            yield* TestLifecycle.writeFile(`${directory}/a.bin`, "theirs");
            const appeared = yield* refusedLater(send, cookie, complete(created));
            assert.deepInclude(appeared, { status: 409, code: "already_exists" });
            yield* expectOnHost(`${directory}/a.bin`, "theirs");
            // And one already there refuses the create before a byte is sent.
            const there = yield* refused(start("/data/a.bin", { ifMatch: null }), 409);
            assert.strictEqual(there.code, "already_exists");

            // A replace names the version it read: a change since refuses it as it completes.
            const read = yield* send(`${base}/files/content?path=/data/a.bin`, { cookie });
            const version = read.headers[Files.FILE_VERSION_HEADER] ?? "";
            const replacing = yield* land("/data/a.bin", { ifMatch: version });
            yield* TestLifecycle.writeFile(`${directory}/a.bin`, "theirs, again");
            const stale = yield* refusedLater(send, cookie, complete(replacing));
            assert.deepInclude(stale, { status: 409, code: "stale_revision" });
            yield* expectOnHost(`${directory}/a.bin`, "theirs, again");

            // Unchanged since the read, or `*`, it lands.
            const fresh = yield* send(`${base}/files/content?path=/data/a.bin`, { cookie });
            const current = fresh.headers[Files.FILE_VERSION_HEADER] ?? "";
            const unchanged = yield* land("/data/a.bin", { ifMatch: current });
            yield* done(send, cookie, complete(unchanged));
            yield* expectOnHost(`${directory}/a.bin`, "new");
            yield* TestLifecycle.writeFile(`${directory}/a.bin`, "theirs");
            const anything = yield* land("/data/a.bin", { ifMatch: "*" });
            yield* done(send, cookie, complete(anything));
            yield* expectOnHost(`${directory}/a.bin`, "new");
          }),
        { helpers },
      ),
    );

    it.effect("creates, appends, completes and aborts resumable uploads", () =>
      TestLifecycle.world(
        (world) =>
          Effect.gen(function* () {
            const { send, cookie, base, directory } = yield* mounted(world);
            const created = yield* send(`${base}/uploads`, {
              method: "POST",
              cookie,
              json: { path: "/data/world.zip", totalBytes: 3, ifMatch: null },
            });
            assert.strictEqual(created.status, 201);
            const upload = yield* as(Files.Upload)(created.json);
            assert.deepInclude(upload, { offset: 0, totalBytes: 3 });

            const chunk = `/v1/uploads/${upload.id}/chunks`;
            const appended = yield* send(`${chunk}?offset=0`, {
              method: "PUT",
              cookie,
              bytes: encoder.encode("abc"),
            }).pipe(Effect.flatMap((sent) => as(Files.Upload)(sent.json)));
            assert.strictEqual(appended.offset, 3);
            yield* refused(
              send(`${chunk}?offset=0`, { method: "PUT", cookie, bytes: encoder.encode("abc") }),
              409,
            );
            const completing = send(`/v1/uploads/${upload.id}/complete`, {
              method: "POST",
              cookie,
            });
            yield* done(send, cookie, completing);
            yield* expectOnHost(`${directory}/world.zip`, "abc");

            const abandoned = yield* send(`${base}/uploads`, {
              method: "POST",
              cookie,
              json: { path: "/data/other.zip", totalBytes: 10, ifMatch: null },
            }).pipe(Effect.flatMap((sent) => as(Files.Upload)(sent.json)));
            const other = yield* elsewhere(send, cookie);
            yield* inviteBob(send, cookie, Access.orgScope(other.org.id));
            const bob = yield* signIn(send, "bob");
            const foreign = yield* send(`/v1/uploads/${abandoned.id}`, {
              method: "DELETE",
              cookie: bob,
            });
            yield* answersProblem(Effect.succeed(foreign), 404);
            assert.deepInclude(foreign.json, { id: abandoned.id });

            yield* answers(send(`/v1/uploads/${abandoned.id}`, { method: "DELETE", cookie }), 204);
            yield* answersProblem(
              send(`/v1/uploads/${abandoned.id}/complete`, { method: "POST", cookie }),
              404,
            );
          }),
        { helpers },
      ),
    );
  });
});
