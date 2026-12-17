import { Access, Files } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { NO_LEVELS } from "#access/PermissionMatrix.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  as,
  bodyAs,
  Created,
  done,
  elsewhere,
  harness,
  inviteBob,
  jsonText,
  lazyBody,
  makeVolume,
  MiB,
  refused,
  refusedLater,
  type Sent,
  seed,
  signIn,
  testWith,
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

const withMount = testWith(mounted, { helpers });

const streamed = Effect.fn("FilesTest.streamed")(function* (sent: Sent) {
  const body = sent.response.body;
  if (body._tag !== "Stream") return assert.fail(`a ${body._tag} body, not a stream`);
  const chunks = yield* Stream.runCollect(Stream.orDie(body.stream));
  return Buffer.concat(chunks);
});

layer(TestStore.platform, { buildPerTest: true })("files routes", (it) => {
  describe("files", () => {
    it.effect(
      "writes and reads raw bytes with the mode, lists modes as octal strings",
      withMount(function* ({ send, cookie, base, directory }) {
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
        const read = yield* send.get(file, cookie);
        assert.strictEqual(read.status, 200);
        assert.strictEqual(read.headers["content-type"], "application/octet-stream");
        assert.strictEqual(read.headers[Files.FILE_MODE_HEADER], "0644");
        assert.strictEqual(decoder.decode(read.bytes), "motd=hi");
        yield* answers(send.post(`${base}/files/mkdir`, cookie, { path: "/data/world" }), 204);

        const listing = yield* send
          .get(`${base}/files?path=/data`, cookie)
          .pipe(bodyAs(Files.FileListing));
        assert.deepStrictEqual(
          Arr.map(listing.entries, (entry) => [entry.name, entry.type, entry.mode]),
          [
            ["fresh.txt", "file", "0644"],
            ["server.properties", "file", "0644"],
            ["world", "directory", "0755"],
          ],
        );
        const raw = yield* send.get(`${base}/files?path=/data`, cookie);
        const text = yield* jsonText(raw.json);
        assert.include(text, '"mode":"0644"');
        assert.include(text, '"modifiedAt":"1970-01-01T00:00:00.000Z"');

        const missing = yield* send.get(`${base}/files/content?path=/data/nope`, cookie);
        yield* answersProblem(Effect.succeed(missing), 404);
        assert.deepInclude(missing.json, { id: "/data/nope" });
        yield* refused(send.get(`${base}/files?path=/etc`, cookie), 422);
      }),
    );

    it.effect(
      "saves only over the version it read, and says when another save came first",
      withMount(function* ({ send, cookie, base, directory }) {
        const file = `${base}/files/content?path=/data/ops.json`;
        const put = (text: string, headers: Readonly<Record<string, string>> = {}) =>
          send(file, { method: "PUT", cookie, bytes: encoder.encode(text), headers });
        const versionOf = Effect.map(send.get(file, cookie), (read) => {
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
        const saved = yield* put('["ada","bob"]', { "if-match": b }).pipe(bodyAs(Files.FileSaved));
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
    );

    it.effect(
      "makes, renames, deletes, extracts and compresses through the helper",
      withMount(function* ({ send, cookie, base, directory }) {
        const post = (action: string, json: unknown) =>
          send.post(`${base}/files/${action}`, cookie, json);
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
            sources: ["/data/world"],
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
    );
    it.effect(
      "refuses a reading token a file change until its grants reach Data write",
      withMount(function* ({ send, cookie, base }, world) {
        const viewer = { scope: Access.orgScope(world.org), roleId: Access.VIEWER_ROLE_ID };
        const minted = yield* send
          .post("/v1/me/tokens", cookie, { expiresAt: null, name: "agent", grants: [viewer] })
          .pipe(bodyAs(Created));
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
          send.patch(`/v1/me/tokens/${minted.token.id}`, cookie, {
            grants: [
              viewer,
              { scope: Access.orgScope(world.org), category: "data", level: "write" },
            ],
          }),
          200,
        );
        yield* answers(post("mkdir", { path: "/data/world" }), 204);
        yield* done(send, cookie, post("delete", { path: "/data/a.txt" }));
      }),
    );
  });

  describe("roots", () => {
    it.effect(
      "names the volumes to a role that may read the files but not the configuration",
      withMount(function* ({ send, cookie, base, unit }, world) {
        const role = yield* send
          .post(`/v1/orgs/${world.org}/roles`, cookie, {
            name: "Data steward",
            levels: { ...NO_LEVELS, power: "read", data: "write" },
          })
          .pipe(bodyAs(Access.Role));
        yield* inviteBob(send, cookie, Access.orgScope(world.org), role.id);
        const bob = yield* signIn(send, "bob");

        // The configuration, mounts and all, stays hidden...
        yield* send
          .get(`/v1/units/${unit.id}`, bob)
          .pipe(
            Effect.flatMap((sent) =>
              as(Schema.Struct({ unit: Schema.Struct({ config: Schema.Null }) }))(sent.json),
            ),
          );
        // ...yet the volumes the files live on are named, as the owner sees them.
        const roots = yield* send.get(`${base}/files/roots`, bob).pipe(bodyAs(Files.FileRoots));
        const owners = yield* send.get(`${base}/files/roots`, cookie).pipe(bodyAs(Files.FileRoots));
        assert.deepStrictEqual(
          Arr.map(roots.mounts, (mount) => [mount.target, mount.volumeName, mount.readOnly]),
          [["/data", "data", false]],
        );
        assert.deepStrictEqual(roots, owners);
        yield* answers(send.get(`${base}/files?path=/data`, bob), 200);
      }),
    );
  });

  describe("symlinks", () => {
    it.effect(
      "refuses a path through a symlink as 422, naming only the container path",
      withMount(function* ({ send, cookie, base, directory }) {
        yield* TestLifecycle.symlink(`${directory}/escape`, "/etc");
        const calls = [
          send.get(`${base}/files/content?path=/data/escape`, cookie),
          send(`${base}/files/content?path=/data/escape/passwd`, {
            method: "PUT",
            cookie,
            bytes: encoder.encode("root::0:0::/:/bin/sh"),
            headers: ANY,
          }),
          send.post(`${base}/files/mkdir`, cookie, { path: "/data/escape/inside" }),
        ];
        for (const call of calls) {
          const refusal = yield* refused(call, 422);
          assert.strictEqual(refusal.code, "path_refused");
          assert.include(refusal.detail, "symbolic link");
          assert.notInclude(refusal.detail, directory);
          assert.notInclude(refusal.detail, "/srv/");
        }

        // A parent swapped for a symlink before upload completion is refused as 422, not 500.
        yield* answers(send.post(`${base}/files/mkdir`, cookie, { path: "/data/staged" }), 204);
        const upload = yield* send
          .post(`${base}/uploads`, cookie, {
            path: "/data/staged/out.bin",
            totalBytes: 2,
            ifMatch: null,
          })
          .pipe(bodyAs(Files.Upload));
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
          send.post(`/v1/uploads/${upload.id}/complete`, cookie),
        );
        assert.deepInclude(completed, { status: 422, code: "path_refused" });
        assert.include(completed.detail, "/data/staged/out.bin");
        assert.notInclude(completed.detail, directory);
      }),
    );
  });

  describe("body limits", () => {
    it.effect(
      "answers 413 once a file or chunk body passes 8 MiB, without reading it all",
      withMount(function* ({ send, cookie, base, directory }) {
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

        const upload = yield* send
          .post(`${base}/uploads`, cookie, {
            path: "/data/up.bin",
            totalBytes: 32 * MiB,
            ifMatch: null,
          })
          .pipe(bodyAs(Files.Upload));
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
    );
  });

  describe("downloads", () => {
    it.effect(
      "streams a file past the 8 MiB the editor reads, as an attachment",
      withMount(function* ({ send, cookie, base, directory }) {
        const big = new Uint8Array(12 * MiB).map((_, index) => index % 251);
        yield* TestLifecycle.writeFile(`${directory}/région 1.mca`, big);
        const path = encodeURIComponent("/data/région 1.mca");
        const tooBig = yield* refused(send.get(`${base}/files/content?path=${path}`, cookie), 422);
        assert.strictEqual(tooBig.code, "path_refused");
        const got = yield* send.get(`${base}/files/download?path=${path}`, cookie);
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

        yield* answersProblem(send.get(`${base}/files/download?path=/data/nope`, cookie), 404);
        yield* answers(send.post(`${base}/files/mkdir`, cookie, { path: "/data/world" }), 204);
        const folder = yield* refused(
          send.get(`${base}/files/download?path=/data/world`, cookie),
          422,
        );
        assert.strictEqual(folder.code, "path_refused");
      }),
    );

    it.effect(
      "sends the range a viewer pages to, and the whole file when it cannot",
      withMount(function* ({ send, cookie, base, directory }) {
        const log = new Uint8Array(3000).map((_, index) => 0x61 + (index % 26));
        yield* TestLifecycle.writeFile(`${directory}/latest.log`, log);
        const url = `${base}/files/download?path=/data/latest.log`;
        const get = (headers: Readonly<Record<string, string>>) => send(url, { cookie, headers });
        const whole = yield* get({});
        assert.strictEqual(whole.status, 200);
        assert.strictEqual(whole.headers["accept-ranges"], "bytes");

        for (const [range, first, last] of [
          ["bytes=0-1", 0, 1],
          ["bytes=1000-", 1000, 2999],
          ["bytes=-500", 2500, 2999],
          ["bytes=2990-99999", 2990, 2999],
          ["bytes=-99999", 0, 2999],
        ] as const) {
          const sent = yield* get({ range });
          assert.strictEqual(sent.status, 206, range);
          assert.strictEqual(sent.headers["content-range"], `bytes ${first}-${last}/3000`);
          assert.strictEqual(sent.headers["content-length"], String(last - first + 1));
          assert.strictEqual(sent.headers["content-type"], "application/octet-stream");
          assert.match(sent.headers["content-disposition"] ?? "", /^attachment;/u);
          assert.isTrue(
            (yield* streamed(sent)).equals(Buffer.from(log.subarray(first, last + 1))),
            range,
          );
        }

        for (const range of ["bytes=3000-", "bytes=-0"]) {
          const past = yield* get({ range });
          assert.strictEqual(past.status, 416, range);
          assert.strictEqual(past.headers["content-range"], "bytes */3000");
          assert.deepInclude(past.json, { status: 416, title: "Range not satisfiable" });
        }

        for (const [label, headers] of [
          ["two ranges", { range: "bytes=0-1,5-6" }],
          ["backwards", { range: "bytes=9-1" }],
          ["another unit", { range: "lines=0-1" }],
          ["an ETag", { range: "bytes=1-2", "if-range": '"v1"' }],
          ["a date", { range: "bytes=3000-", "if-range": "Wed, 21 Oct 2015 07:28:00 GMT" }],
        ] as const) {
          const all = yield* get(headers);
          assert.strictEqual(all.status, 200, label);
          assert.strictEqual(all.headers["content-length"], "3000");
          assert.isUndefined(all.headers["content-range"]);
        }

        // An empty file has no byte to range over.
        yield* TestLifecycle.writeFile(`${directory}/empty.log`, "");
        const empty = yield* send(`${base}/files/download?path=/data/empty.log`, {
          cookie,
          headers: { range: "bytes=0-" },
        });
        assert.strictEqual(empty.status, 416);
        assert.strictEqual(empty.headers["content-range"], "bytes */0");
      }),
    );

    it.effect(
      "ends a range early when the file shrinks before it is read",
      withMount(function* ({ send, cookie, base, directory }) {
        yield* TestLifecycle.writeFile(`${directory}/latest.log`, "x".repeat(200_000));
        const sent = yield* send(`${base}/files/download?path=/data/latest.log`, {
          cookie,
          headers: { range: "bytes=100000-" },
        });
        assert.strictEqual(sent.status, 206);
        assert.strictEqual(sent.headers["content-length"], "100000");
        // Rotated between the answer and its body: the body fails rather than send short.
        yield* TestLifecycle.writeFile(`${directory}/latest.log`, "new\n");
        const body = sent.response.body;
        if (body._tag !== "Stream") return assert.fail(`a ${body._tag} body, not a stream`);
        const ended = yield* Effect.exit(Stream.runDrain(Stream.orDie(body.stream)));
        assert.isTrue(Exit.isFailure(ended));
        assert.include(Exit.isFailure(ended) ? Cause.pretty(ended.cause) : "", "FileUnreadable");
      }),
    );

    it.effect(
      "keeps a download from whoever may not read the unit's files",
      withMount(function* ({ send, cookie, base, directory, unit }) {
        yield* TestLifecycle.writeFile(`${directory}/secret.txt`, "hidden");
        const anonymous = yield* send(`${base}/files/download?path=/data/secret.txt`, {});
        assert.strictEqual(anonymous.status, 401);
        const other = yield* elsewhere(send, cookie);
        yield* inviteBob(send, cookie, Access.orgScope(other.org.id));
        const bob = yield* signIn(send, "bob");
        const foreign = yield* send.get(`${base}/files/download?path=/data/secret.txt`, bob);
        yield* answersProblem(Effect.succeed(foreign), 404);
        assert.deepInclude(foreign.json, { id: unit.id });
      }),
    );
  });

  describe("search", () => {
    const LOG = "[12:00] Server started\n[12:01] ERROR: disk full\n[12:02] error again\n";

    it.effect(
      "finds a literal text in a file of any size, with lines and offsets",
      withMount(function* ({ send, cookie, base, directory }) {
        const big = `${"[11:59] tick\n".repeat(700_000)}${LOG}`;
        yield* TestLifecycle.writeFile(`${directory}/latest.log`, big);
        const search = (query: Readonly<Record<string, string>>) =>
          send.get(
            `${base}/files/search?${new URLSearchParams({ path: "/data/latest.log", ...query }).toString()}`,
            cookie,
          );
        const any = yield* search({ query: "error" });
        assert.strictEqual(any.status, 200);
        const found = yield* bodyAs(Files.FileSearch)(Effect.succeed(any));
        assert.strictEqual(found.size, big.length);
        assert.isFalse(found.truncated);
        assert.deepStrictEqual(
          found.matches.map(({ line, offset, text, from, to }) => ({
            line,
            offset,
            hit: text.slice(from, to),
            text,
          })),
          [
            {
              line: 700_002,
              offset: big.indexOf("ERROR"),
              hit: "ERROR",
              text: "[12:01] ERROR: disk full",
            },
            {
              line: 700_003,
              offset: big.indexOf("error"),
              hit: "error",
              text: "[12:02] error again",
            },
          ],
        );
        assert.isUndefined(any.headers[Files.FILE_SECRET_HEADER]);

        const exact = yield* bodyAs(Files.FileSearch)(
          search({ query: "ERROR", caseSensitive: "true" }),
        );
        assert.deepStrictEqual(
          exact.matches.map((match) => match.line),
          [700_002],
        );
        // A pattern is only text: nothing here holds a literal `.*`.
        const literal = yield* bodyAs(Files.FileSearch)(search({ query: ".*" }));
        assert.deepStrictEqual(literal.matches, []);
        const capped = yield* bodyAs(Files.FileSearch)(search({ query: "tick", limit: "3" }));
        assert.deepStrictEqual(
          capped.matches.map((match) => match.line),
          [1, 2, 3],
        );
        assert.isTrue(capped.truncated);

        for (const [label, query] of [
          ["empty", { query: "" }],
          ["across lines", { query: "a\nb" }],
          ["over the limit", { query: "a", limit: "501" }],
        ] as const) {
          const bad = yield* search(query);
          assert.strictEqual(bad.status, 400, label);
        }
      }),
    );

    it.effect(
      "refuses what it cannot search, as a download does",
      withMount(function* ({ send, cookie, base, directory, unit }) {
        const search = (path: string, who = cookie) =>
          send.get(`${base}/files/search?path=${encodeURIComponent(path)}&query=a`, who);
        yield* TestLifecycle.writeFile(`${directory}/empty.log`, "");
        const empty = yield* bodyAs(Files.FileSearch)(search("/data/empty.log"));
        assert.deepStrictEqual(empty, { size: 0, matches: [], truncated: false });

        yield* TestLifecycle.writeFile(`${directory}/world.dat`, Uint8Array.from([0x61, 0, 0x61]));
        const binary = yield* refused(search("/data/world.dat"), 422);
        assert.strictEqual(binary.code, "path_refused");
        yield* answers(send.post(`${base}/files/mkdir`, cookie, { path: "/data/logs" }), 204);
        const folder = yield* refused(search("/data/logs"), 422);
        assert.strictEqual(folder.code, "path_refused");
        const missing = yield* search("/data/nope.log");
        yield* answersProblem(Effect.succeed(missing), 404);
        assert.deepInclude(missing.json, { id: "/data/nope.log" });
        for (const path of ["/data/../etc/passwd", "/etc/shadow", "data/x.log"]) {
          const outside = yield* search(path);
          assert.oneOf(outside.status, [404, 422], path);
        }

        yield* TestLifecycle.writeFile(`${directory}/secret.log`, "a");
        const anonymous = yield* send(`${base}/files/search?path=/data/secret.log&query=a`, {});
        assert.strictEqual(anonymous.status, 401);
        const other = yield* elsewhere(send, cookie);
        yield* inviteBob(send, cookie, Access.orgScope(other.org.id));
        const bob = yield* signIn(send, "bob");
        const foreign = yield* search("/data/secret.log", bob);
        yield* answersProblem(Effect.succeed(foreign), 404);
        assert.deepInclude(foreign.json, { id: unit.id });
      }),
    );
  });

  describe("media previews", () => {
    const PNG = new Uint8Array(3000).map((_, index) => index % 251);

    it.effect(
      "serves images, video and audio inline, typed by extension and sandboxed",
      withMount(function* ({ send, cookie, base, directory }) {
        const media = (name: string) =>
          send.get(`${base}/files/media?path=${encodeURIComponent(`/data/${name}`)}`, cookie);
        yield* TestLifecycle.writeFile(`${directory}/Crème brûlée.PNG`, PNG);
        const image = yield* media("Crème brûlée.PNG");
        assert.strictEqual(image.status, 200);
        assert.strictEqual(image.headers["content-type"], "image/png");
        assert.strictEqual(image.headers["content-length"], "3000");
        assert.strictEqual(image.headers["accept-ranges"], "bytes");
        assert.strictEqual(
          image.headers["content-disposition"],
          "inline; filename=\"Cr_me br_l_e.PNG\"; filename*=UTF-8''Cr%C3%A8me%20br%C3%BBl%C3%A9e.PNG",
        );
        assert.strictEqual(image.headers["x-content-type-options"], "nosniff");
        assert.strictEqual(image.headers["cache-control"], "no-store");
        assert.isTrue((yield* streamed(image)).equals(Buffer.from(PNG)));

        // An SVG is a document: opened on its own, it may run no script, panel policy or not.
        yield* TestLifecycle.writeFile(
          `${directory}/logo.svg`,
          '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        );
        const svg = yield* media("logo.svg");
        assert.strictEqual(svg.status, 200);
        assert.strictEqual(svg.headers["content-type"], "image/svg+xml");
        const policy = svg.headers["content-security-policy"] ?? "";
        assert.match(policy, /^sandbox;/u);
        assert.include(policy, "default-src 'none'");
        assert.notInclude(policy, "script-src");
        assert.strictEqual(svg.headers["x-frame-options"], "DENY");

        for (const [name, type] of [
          ["clip.mp4", "video/mp4"],
          ["clip.webm", "video/webm"],
          ["theme.mp3", "audio/mpeg"],
          ["theme.opus", "audio/ogg"],
          ["theme.flac", "audio/flac"],
        ] as const) {
          yield* TestLifecycle.writeFile(`${directory}/${name}`, "bytes");
          const sent = yield* media(name);
          assert.strictEqual(sent.status, 200, name);
          assert.strictEqual(sent.headers["content-type"], type, name);
        }

        // Anything else stays a download: a browser would render html, or sniff the rest.
        for (const name of ["page.html", "logo.svgz", "server.properties", "clip.mov", "png"]) {
          yield* TestLifecycle.writeFile(`${directory}/${name}`, "<script>alert(1)</script>");
          const refusal = yield* refused(media(name), 422);
          assert.strictEqual(refusal.code, "path_refused", name);
        }
        // The panel's own pages keep their policy, and may play media from the node.
        const panel = yield* send.get(`${base}/files?path=/data`, cookie);
        assert.include(panel.headers["content-security-policy"], "media-src 'self'");
        assert.notInclude(panel.headers["content-security-policy"], "sandbox");
      }),
    );

    it.effect(
      "sends the range a player seeks to, and says when it is past the end",
      withMount(function* ({ send, cookie, base, directory }) {
        yield* TestLifecycle.writeFile(`${directory}/clip.mp4`, PNG);
        const seek = (range: string) =>
          send(`${base}/files/media?path=/data/clip.mp4`, { cookie, headers: { range } });
        const expect = Effect.fn("FilesTest.seeks")(function* (
          range: string,
          first: number,
          last: number,
        ) {
          const sent = yield* seek(range);
          assert.strictEqual(sent.status, 206, range);
          assert.strictEqual(sent.headers["content-range"], `bytes ${first}-${last}/3000`);
          assert.strictEqual(sent.headers["content-length"], String(last - first + 1));
          assert.strictEqual(sent.headers["content-type"], "video/mp4");
          const got = yield* streamed(sent);
          assert.isTrue(got.equals(Buffer.from(PNG.subarray(first, last + 1))), range);
        });
        yield* expect("bytes=0-1", 0, 1);
        yield* expect("bytes=1000-", 1000, 2999);
        yield* expect("bytes=-500", 2500, 2999);
        yield* expect("bytes=2990-99999", 2990, 2999);
        yield* expect("bytes=-99999", 0, 2999);

        const past = yield* seek("bytes=3000-");
        assert.strictEqual(past.status, 416);
        assert.strictEqual(past.headers["content-range"], "bytes */3000");
        assert.deepInclude(past.json, { status: 416, title: "Range not satisfiable" });

        // What it cannot honour, it ignores: the whole file.
        for (const range of ["bytes=0-1,5-6", "bytes=9-1", "items=0-1", "bytes=x-"]) {
          const whole = yield* seek(range);
          assert.strictEqual(whole.status, 200, range);
          assert.strictEqual(whole.headers["content-length"], "3000", range);
          assert.isUndefined(whole.headers["content-range"], range);
        }
      }),
    );

    it.effect(
      "sends the whole file when the range is conditional, having no validator to match",
      withMount(function* ({ send, cookie, base, directory }) {
        yield* TestLifecycle.writeFile(`${directory}/clip.mp4`, PNG);
        const seek = (headers: Readonly<Record<string, string>>) =>
          send(`${base}/files/media?path=/data/clip.mp4`, { cookie, headers });
        // RFC 9110 §13.1.5: an If-Range this route cannot match means the range is ignored.
        for (const ifRange of ['"old"', 'W/"old"', "Wed, 21 Oct 2015 07:28:00 GMT"]) {
          for (const range of ["bytes=1-2", "bytes=3000-"]) {
            const whole = yield* seek({ range, "if-range": ifRange });
            assert.strictEqual(whole.status, 200, `${range} if ${ifRange}`);
            assert.strictEqual(whole.headers["content-length"], "3000");
            assert.isUndefined(whole.headers["content-range"]);
            assert.isTrue((yield* streamed(whole)).equals(Buffer.from(PNG)));
          }
        }
      }),
    );

    it.effect(
      "keeps a preview from whoever may not read the unit's files, as a download does",
      withMount(function* ({ send, cookie, base, directory, unit }) {
        yield* TestLifecycle.writeFile(`${directory}/secret.png`, PNG);
        const url = `${base}/files/media?path=/data/secret.png`;
        const anonymous = yield* send(url, {});
        assert.strictEqual(anonymous.status, 401);
        const other = yield* elsewhere(send, cookie);
        yield* inviteBob(send, cookie, Access.orgScope(other.org.id));
        const bob = yield* signIn(send, "bob");
        // A hidden unit is not found, whatever the name asks for.
        for (const path of ["/data/secret.png", "/data/secret.exe"]) {
          const foreign = yield* send.get(`${base}/files/media?path=${path}`, bob);
          yield* answersProblem(Effect.succeed(foreign), 404);
          assert.deepInclude(foreign.json, { id: unit.id });
        }

        const missing = yield* send.get(`${base}/files/media?path=/data/nope.png`, cookie);
        yield* answersProblem(Effect.succeed(missing), 404);
        assert.deepInclude(missing.json, { id: "/data/nope.png" });
        yield* answers(send.post(`${base}/files/mkdir`, cookie, { path: "/data/art.png" }), 204);
        const folder = yield* refused(
          send.get(`${base}/files/media?path=/data/art.png`, cookie),
          422,
        );
        assert.strictEqual(folder.code, "path_refused");
        for (const path of ["/data/../etc/passwd.png", "/etc/shadow.png", "data/x.png"]) {
          const outside = yield* send.get(
            `${base}/files/media?path=${encodeURIComponent(path)}`,
            cookie,
          );
          assert.oneOf(outside.status, [404, 422], path);
          assert.notStrictEqual(outside.headers["content-type"], "image/png", path);
        }
      }),
    );
  });

  describe("archives", () => {
    it.effect(
      "packs over an archive already there only when asked to replace it",
      withMount(function* ({ send, cookie, base, directory }) {
        yield* TestLifecycle.writeFile(`${directory}/world.tar.gz`, "theirs");
        const pack = (over: Readonly<Record<string, unknown>>) =>
          send.post(`${base}/files/compress`, cookie, {
            sources: ["/data/server.properties"],
            archive: "/data/world.tar.gz",
            replace: false,
            ...over,
          });
        const there = yield* refused(pack({}), 409);
        assert.strictEqual(there.code, "already_exists");
        yield* expectOnHost(`${directory}/world.tar.gz`, "theirs");
        const asked = yield* pack({ replace: true });
        assert.notStrictEqual(asked.status, 409);
      }),
    );
  });

  describe("uploads", () => {
    it.effect(
      "lands only over what it was created over, checked again when it completes",
      withMount(function* ({ send, cookie, base, directory }) {
        const start = (path: string, over: Readonly<Record<string, unknown>>) =>
          send.post(`${base}/uploads`, cookie, { path, totalBytes: 3, ...over });
        const land = Effect.fn("FilesTest.land")(function* (
          path: string,
          over: Readonly<Record<string, unknown>>,
        ) {
          const upload = yield* start(path, over).pipe(bodyAs(Files.Upload));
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
        const complete = (url: string) => send.post(url, cookie);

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
        const read = yield* send.get(`${base}/files/content?path=/data/a.bin`, cookie);
        const version = read.headers[Files.FILE_VERSION_HEADER] ?? "";
        const replacing = yield* land("/data/a.bin", { ifMatch: version });
        yield* TestLifecycle.writeFile(`${directory}/a.bin`, "theirs, again");
        const stale = yield* refusedLater(send, cookie, complete(replacing));
        assert.deepInclude(stale, { status: 409, code: "stale_revision" });
        yield* expectOnHost(`${directory}/a.bin`, "theirs, again");

        // Unchanged since the read, or `*`, it lands.
        const fresh = yield* send.get(`${base}/files/content?path=/data/a.bin`, cookie);
        const current = fresh.headers[Files.FILE_VERSION_HEADER] ?? "";
        const unchanged = yield* land("/data/a.bin", { ifMatch: current });
        yield* done(send, cookie, complete(unchanged));
        yield* expectOnHost(`${directory}/a.bin`, "new");
        yield* TestLifecycle.writeFile(`${directory}/a.bin`, "theirs");
        const anything = yield* land("/data/a.bin", { ifMatch: "*" });
        yield* done(send, cookie, complete(anything));
        yield* expectOnHost(`${directory}/a.bin`, "new");
      }),
    );

    it.effect(
      "creates, appends, completes and aborts resumable uploads",
      withMount(function* ({ send, cookie, base, directory }) {
        const created = yield* send.post(`${base}/uploads`, cookie, {
          path: "/data/world.zip",
          totalBytes: 3,
          ifMatch: null,
        });
        assert.strictEqual(created.status, 201);
        const upload = yield* as(Files.Upload)(created.json);
        assert.deepInclude(upload, { offset: 0, totalBytes: 3 });

        const chunk = `/v1/uploads/${upload.id}/chunks`;
        const appended = yield* send(`${chunk}?offset=0`, {
          method: "PUT",
          cookie,
          bytes: encoder.encode("abc"),
        }).pipe(bodyAs(Files.Upload));
        assert.strictEqual(appended.offset, 3);
        yield* refused(
          send(`${chunk}?offset=0`, { method: "PUT", cookie, bytes: encoder.encode("abc") }),
          409,
        );
        const completing = send.post(`/v1/uploads/${upload.id}/complete`, cookie);
        yield* done(send, cookie, completing);
        yield* expectOnHost(`${directory}/world.zip`, "abc");

        const abandoned = yield* send
          .post(`${base}/uploads`, cookie, {
            path: "/data/other.zip",
            totalBytes: 10,
            ifMatch: null,
          })
          .pipe(bodyAs(Files.Upload));
        const other = yield* elsewhere(send, cookie);
        yield* inviteBob(send, cookie, Access.orgScope(other.org.id));
        const bob = yield* signIn(send, "bob");
        const foreign = yield* send.delete(`/v1/uploads/${abandoned.id}`, bob);
        yield* answersProblem(Effect.succeed(foreign), 404);
        assert.deepInclude(foreign.json, { id: abandoned.id });

        yield* answers(send.delete(`/v1/uploads/${abandoned.id}`, cookie), 204);
        yield* answersProblem(send.post(`/v1/uploads/${abandoned.id}/complete`, cookie), 404);
      }),
    );
  });
});
