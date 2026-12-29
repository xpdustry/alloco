import * as NodeZlib from "node:zlib";

import { KnownSecrets } from "@alloco/runtime/engine/KnownSecrets.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as AccessLog from "./AccessLog.ts";
import * as GatewayConfig from "./CaddyConfig.ts";

/** Unix seconds of the first line; each line is a second later than the one before. */
const T0 = 1_797_900_000;

interface Line {
  readonly unit?: string;
  readonly uri?: string;
  readonly status?: number;
  readonly method?: string;
  readonly host?: string;
  /** Seconds after `T0` it was logged at, when not its place in the file. */
  readonly at?: number;
  /** What else the line holds, as a forged field would. */
  readonly extra?: Readonly<Record<string, unknown>>;
}

const encodeJson = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown));

/** An access log line as Caddy writes it, `ts` second. */
const lineAt = (ts: number, line: Line) =>
  Option.getOrThrow(
    encodeJson({
      level: "info",
      ts,
      logger: "http.log.access.alloco",
      msg: "handled request",
      request: {
        remote_ip: "172.18.0.1",
        client_ip: "203.0.113.9",
        proto: "HTTP/2.0",
        method: line.method ?? "GET",
        host: line.host ?? "app.example.com",
        uri: line.uri ?? `/page/${ts - T0}`,
        headers: { "User-Agent": ["curl/8"] },
      },
      bytes_read: 0,
      duration: 0.0123,
      size: 512,
      status: line.status ?? 200,
      ...(line.unit === undefined ? {} : { [GatewayConfig.UNIT_FIELD]: line.unit }),
      ...line.extra,
    }),
  );

const linesFrom = (first: number, lines: ReadonlyArray<Line>) =>
  Arr.join(
    Arr.map(lines, (line, index) => `${lineAt(T0 + (line.at ?? first + index), line)}\n`),
    "",
  );

const SECRET = "p@ss/w0rd";

const logIn = (options: AccessLog.Options) =>
  Effect.provideService(
    AccessLog.make(options),
    KnownSecrets,
    KnownSecrets.of({
      of: (unit) => Effect.succeed(() => (unit === "unit_a" ? [Redacted.make(SECRET)] : [])),
    }),
  );

const scene = Effect.fn("AccessLogTest.scene")(function* (files: {
  readonly live: string;
  readonly rolled?: ReadonlyArray<readonly [string, string]>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-access-" });
  yield* fs.writeFileString(`${dir}/access.log`, files.live);
  for (const [name, text] of files.rolled ?? []) {
    yield* fs.writeFile(
      `${dir}/${name}`,
      name.endsWith(".gz") ? NodeZlib.gzipSync(text) : new TextEncoder().encode(text),
    );
  }
  return yield* logIn({ accessLog: `${dir}/access.log` });
});

const uris = (page: AccessLog.Page) => Arr.map(page.requests, (request) => request.uri);

const rollName = (seconds: number, ext: string) =>
  `access-${DateTime.formatIso(DateTime.makeUnsafe((T0 + seconds) * 1000))
    .replaceAll(":", "-")
    .slice(0, -1)}${ext}`;

/** Every page from the first, `limit` at a time. */
const allPages = Effect.fn("AccessLogTest.allPages")(function* (
  log: Effect.Success<ReturnType<typeof AccessLog.make>>,
  query: AccessLog.Query,
) {
  const found: Array<string> = [];
  let next: string | null | undefined;
  for (let guard = 0; next !== null && guard < 100; guard += 1) {
    const page = yield* log.read("unit_a", { ...query, cursor: next ?? undefined });
    found.push(...uris(page));
    next = page.next;
  }
  return found;
});

layer(Layer.merge(BunFileSystem.layer, Path.layer), { buildPerTest: true })(
  "domains/AccessLog",
  (it) => {
    it.effect("reads a unit's requests newest first, across rolled gzip files", () =>
      Effect.gen(function* () {
        // Lines 0-9 were rolled (gzipped) at line 10, the rest are live; every other line is another unit's.
        const units = Arr.makeBy(20, (index) => ({ unit: index % 2 === 0 ? "unit_a" : "unit_b" }));
        const log = yield* scene({
          live: linesFrom(10, units.slice(10)),
          rolled: [[rollName(10, ".log.gz"), linesFrom(0, units.slice(0, 10))]],
        });
        const page = yield* log.read("unit_a", { limit: 7 });
        assert.deepStrictEqual(uris(page), [
          "/page/18",
          "/page/16",
          "/page/14",
          "/page/12",
          "/page/10",
          "/page/8",
          "/page/6",
        ]);
        assert.deepInclude(page.requests[0], {
          at: (T0 + 18) * 1000,
          method: "GET",
          host: "app.example.com",
          status: 200,
          durationMs: 12.3,
          bytes: 512,
          clientIp: "203.0.113.9",
        });
        assert.isNotNull(page.next);
        const rest = yield* log.read("unit_a", { limit: 7, cursor: page.next ?? "" });
        assert.deepStrictEqual(uris(rest), ["/page/4", "/page/2", "/page/0"]);
        assert.isNull(rest.next);
        const none = yield* log.read("unit_c", { limit: 5 });
        assert.deepStrictEqual(uris(none), []);
      }),
    );

    it.effect("masks the server's secrets in a URL, before a filter can find them", () =>
      Effect.gen(function* () {
        const uri = `/hook?to=${encodeURIComponent(SECRET)}`;
        const log = yield* scene({ live: linesFrom(0, [{ unit: "unit_a", uri }]) });
        const page = yield* log.read("unit_a", { limit: 5 });
        const probed = yield* log.read("unit_a", { limit: 5, path: "p%40ss" });
        assert.deepStrictEqual(uris(page), ["/hook?to=[alloco_secret]"]);
        assert.deepStrictEqual(uris(probed), []);
      }),
    );

    it.effect("filters by time, status, method, domain and path, and hides query credentials", () =>
      Effect.gen(function* () {
        const log = yield* scene({
          live: linesFrom(0, [
            { unit: "unit_a", uri: "/api/login?token=s3cret&next=/home", method: "POST" },
            { unit: "unit_a", uri: "/missing", status: 404 },
            { unit: "unit_a", uri: "/API/users?api_key=k&page=2", status: 502 },
            { unit: "unit_a", uri: "/healthz" },
            { unit: "unit_a", uri: "/docs", host: "Docs.Example.com:8443" },
            { uri: "/untagged" },
          ]),
        });
        const read = (query: Omit<AccessLog.Query, "limit">) =>
          Effect.map(log.read("unit_a", { limit: 50, ...query }), uris);
        const [failing, missing, posted, api, window, docs, wild] = yield* Effect.all(
          [
            read({ status: AccessLog.statusFilterOf("5xx") }),
            read({ status: AccessLog.statusFilterOf("404") }),
            read({ method: "post" }),
            read({ path: "/api" }),
            read({ since: (T0 + 1) * 1000, until: (T0 + 2) * 1000 }),
            read({ host: "docs.example.com" }),
            read({ host: "*.example.com" }),
          ],
          { concurrency: 1 },
        );
        assert.deepStrictEqual(failing, ["/API/users?api_key=REDACTED&page=2"]);
        assert.deepStrictEqual(missing, ["/missing"]);
        assert.deepStrictEqual(posted, ["/api/login?token=REDACTED&next=/home"]);
        assert.deepStrictEqual(api, [
          "/API/users?api_key=REDACTED&page=2",
          "/api/login?token=REDACTED&next=/home",
        ]);
        assert.deepStrictEqual(window, ["/API/users?api_key=REDACTED&page=2", "/missing"]);
        assert.deepStrictEqual(docs, ["/docs"]);
        assert.strictEqual(wild.length, 5);
        assert.isUndefined(AccessLog.statusFilterOf("600"));
      }),
    );

    it.effect("hands back a cursor after a few files, and reads on from it", () =>
      Effect.gen(function* () {
        const rolled = Arr.map(
          Arr.range(1, 6),
          (at) =>
            [
              rollName(at, ".log.gz"),
              linesFrom(at, [{ unit: at === 1 ? "unit_a" : "b" }]),
            ] as const,
        );
        const log = yield* scene({ live: "", rolled });
        const first = yield* log.read("unit_a", { limit: 10 });
        assert.deepStrictEqual(uris(first), []);
        assert.isNotNull(first.next);
        const found = yield* allPages(log, { limit: 10 });
        assert.deepStrictEqual(found, ["/page/1"]);
      }),
    );

    it.effect("keeps every line out of order by Caddy's jitter, paging or filtering by time", () =>
      Effect.gen(function* () {
        // In the file's order: Caddy takes the time before it waits to write.
        const log = yield* scene({
          live: linesFrom(0, [
            { unit: "unit_a", at: 0, uri: "/old" },
            { unit: "unit_a", at: 11, uri: "/a1" },
            { unit: "unit_a", at: 1, uri: "/b" },
            { unit: "unit_a", at: 10.5, uri: "/a2" },
            { unit: "unit_a", at: 10.5, uri: "/a2-twin" },
            { unit: "unit_a", at: 12, uri: "/a3" },
          ]),
        });
        const since = yield* log.read("unit_a", { limit: 50, since: (T0 + 10) * 1000 });
        assert.deepStrictEqual(uris(since), ["/a3", "/a2-twin", "/a2", "/a1"]);
        const paged = yield* allPages(log, { limit: 1 });
        assert.deepStrictEqual(paged, ["/a3", "/a2-twin", "/a2", "/b", "/a1", "/old"]);
      }),
    );

    it.effect("reads a roll still compressing once, pages across files, and skips a huge one", () =>
      Effect.gen(function* () {
        const old = linesFrom(0, [{ unit: "unit_a" }, { unit: "unit_a" }]);
        const middle = linesFrom(2, [{ unit: "unit_a" }, { unit: "unit_a" }]);
        const log = yield* scene({
          live: linesFrom(4, [{ unit: "unit_a" }]),
          rolled: [
            [rollName(4, ".log"), middle],
            [rollName(4, ".log.gz"), middle],
            [rollName(2, ".log.gz"), old],
          ],
        });
        const paged = yield* allPages(log, { limit: 2 });
        assert.deepStrictEqual(paged, ["/page/4", "/page/3", "/page/2", "/page/1", "/page/0"]);
        // A rolled file decompressing past what one may is left out, not read whole.
        const huge = `${old}${" ".repeat(33 * 1024 * 1024)}`;
        const small = yield* scene({ live: "", rolled: [[rollName(2, ".log.gz"), huge]] });
        const skipped = yield* small.read("unit_a", { limit: 5 });
        assert.deepStrictEqual(skipped, { requests: [], next: null });
        // A cursor naming a file that is gone reads nothing older.
        const gone = yield* log.read("unit_a", { limit: 5, cursor: "R1.99" });
        assert.deepStrictEqual(gone, { requests: [], next: null });
      }),
    );

    it.effect("reads no more of the live file than a page needs, and every line once", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-access-" });
        const live = `${dir}/access.log`;
        // Lines cross the ends of chunks, and one is longer than a chunk.
        const lines = Arr.makeBy(3000, (index) => ({
          unit: "unit_a",
          uri: `/${index}/${"é".repeat(index === 1500 ? 400_000 : index % 97)}`,
        }));
        yield* fs.writeFileString(live, linesFrom(0, lines));
        let bytes = 0;
        const counted = (file: FileSystem.File) =>
          new Proxy(file, {
            get: (target, key) => {
              if (key !== "readAlloc") return Reflect.get(target, key, target);
              const readAlloc: FileSystem.File["readAlloc"] = (size, options) => {
                bytes += Number(size);
                return target.readAlloc(size, options);
              };
              return readAlloc;
            },
          });
        const log = yield* logIn({ accessLog: live }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFile: () => Effect.die("read whole"),
            open: (path, options) => Effect.map(fs.open(path, options), counted),
          }),
        );
        yield* log.read("unit_a", { limit: 10 });
        assert.isAtMost(bytes, 256 * 1024);
        const found = yield* allPages(log, { limit: 700 });
        assert.deepStrictEqual(found, Arr.reverse(Arr.map(lines, ({ uri }) => uri)));
      }),
    );

    it.effect("loses nothing when a file rolls, or its gzip lands, as it is read", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-access-" });
        const line = (at: number) => linesFrom(at, [{ unit: "unit_a" }]);
        const first = `${dir}/${rollName(1, ".log")}`;
        yield* fs.writeFileString(`${dir}/access.log`, line(1));
        yield* fs.writeFileString(first, line(0));
        // Between the listing and the first open, the gzip replaces its `.log` and the live file rolls.
        const roll = yield* Effect.cached(
          Effect.gen(function* () {
            yield* fs.writeFile(`${first}.gz`, NodeZlib.gzipSync(line(0)));
            yield* fs.remove(first);
            yield* fs.rename(`${dir}/access.log`, `${dir}/${rollName(2, ".log")}`);
            yield* fs.writeFileString(`${dir}/access.log`, line(2));
          }),
        );
        const log = yield* logIn({ accessLog: `${dir}/access.log` }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            open: (path, options) => Effect.andThen(roll, fs.open(path, options)),
          }),
        );
        const page = yield* log.read("unit_a", { limit: 5 });
        assert.deepStrictEqual(uris(page), ["/page/2", "/page/1", "/page/0"]);
        // Alone, the gzip landing is met by the read that listed its `.log`.
        const late = `${dir}/${rollName(2, ".log")}`;
        const zip = yield* Effect.cached(
          Effect.andThen(fs.writeFile(`${late}.gz`, NodeZlib.gzipSync(line(1))), fs.remove(late)),
        );
        const again = yield* logIn({ accessLog: `${dir}/access.log` }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            open: (path, options) => Effect.andThen(zip, fs.open(path, options)),
          }),
        );
        const second = yield* again.read("unit_a", { limit: 5 });
        assert.deepStrictEqual(uris(second), ["/page/2", "/page/1", "/page/0"]);
      }),
    );

    it.effect("takes a line as the unit's only when its own field says so", () =>
      Effect.gen(function* () {
        const log = yield* scene({
          live: linesFrom(0, [
            { unit: "unit_b", uri: "/forged", extra: { forged: { alloco_unit: "unit_a" } } },
            { unit: "unit_a", uri: "/mine" },
          ]),
        });
        const page = yield* log.read("unit_a", { limit: 5 });
        assert.deepStrictEqual(uris(page), ["/mine"]);
      }),
    );

    it.effect("redacts credentials however a query names them", () =>
      Effect.sync(() => {
        assert.strictEqual(
          AccessLog.redacted("/a;session_id=1?%74oken=2&Refresh_Token=3&page=4#token=5"),
          "/a;session_id=REDACTED?%74oken=REDACTED&Refresh_Token=REDACTED&page=4#token=5",
        );
        assert.strictEqual(
          AccessLog.redacted("/a?%74oken=abc?def;ghi&page=1;token=2&q=x;y"),
          "/a?%74oken=REDACTED&page=1;token=REDACTED&q=x;y",
        );
        assert.strictEqual(AccessLog.redacted("/plain/path"), "/plain/path");
      }),
    );

    it.effect("reads nothing when the gateway has never logged", () =>
      Effect.gen(function* () {
        const log = yield* logIn({ accessLog: "/nonexistent/alloco/access.log" });
        const page = yield* log.read("unit_a", { limit: 5 });
        assert.deepStrictEqual(page, { requests: [], next: null });
      }),
    );
  },
);
