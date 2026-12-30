import { Files } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as TestStore from "#store/TestStore.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import {
  answers,
  answersProblem,
  bodyAs,
  done,
  harness,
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
const helpers: TestLifecycle.Helpers = (resolved) => {
  const command = Arr.join(resolved.process.cmd ?? [], " ");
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
  return { ...http, cookie, unit: first, directory, base: `/api/units/${first.id}` };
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
          send(`/api/uploads/${upload.id}/chunks?offset=0`, {
            method: "PUT",
            cookie,
            stream: chunk.stream,
          }),
          413,
        );
        assert.isBelow(chunk.pulled(), 9 * MiB);
        yield* answersProblem(
          send(`/api/uploads/${upload.id}/chunks/?offset=0`, {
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
            send(`/api/uploads/${upload.id}/chunks?offset=0`, {
              method: "PUT",
              cookie,
              bytes: encoder.encode("new"),
            }),
            200,
          );
          return `/api/uploads/${upload.id}/complete`;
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
  });
});
