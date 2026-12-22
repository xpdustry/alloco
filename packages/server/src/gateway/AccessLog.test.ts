import * as NodeZlib from "node:zlib";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as AccessLog from "./AccessLog.ts";
import * as GatewayConfig from "./Config.ts";

/** Unix seconds of the first line; each line is a second later than the one before. */
const T0 = 1_797_900_000;

interface Line {
  readonly unit?: string;
  readonly uri?: string;
  readonly status?: number;
  readonly method?: string;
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
        host: "app.example.com",
        uri: line.uri ?? `/page/${ts - T0}`,
        headers: { "User-Agent": ["curl/8"] },
      },
      bytes_read: 0,
      duration: 0.0123,
      size: 512,
      status: line.status ?? 200,
      ...(line.unit === undefined ? {} : { [GatewayConfig.UNIT_FIELD]: line.unit }),
    }),
  );

const linesFrom = (first: number, lines: ReadonlyArray<Line>) =>
  Arr.join(
    Arr.map(lines, (line, index) => `${lineAt(T0 + first + index, line)}\n`),
    "",
  );

const scene = Effect.fn("AccessLogTest.scene")(function* (
  files: { readonly live: string; readonly rolled?: ReadonlyArray<readonly [string, string]> },
  options: Omit<AccessLog.Options, "accessLog"> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-access-" });
  yield* fs.writeFileString(`${dir}/access.log`, files.live);
  for (const [name, text] of files.rolled ?? []) {
    yield* fs.writeFile(
      `${dir}/${name}`,
      name.endsWith(".gz") ? NodeZlib.gzipSync(text) : new TextEncoder().encode(text),
    );
  }
  return yield* AccessLog.make({ accessLog: `${dir}/access.log`, ...options });
});

const uris = (page: AccessLog.Page) => Arr.map(page.requests, (request) => request.uri);

layer(NodeFileSystem.layer, { buildPerTest: true })("gateway/AccessLog", (it) => {
  it.effect("reads a unit's requests newest first, across chunks and rolled gzip files", () =>
    Effect.gen(function* () {
      // Lines 0-9 were rolled (gzipped) at line 10, the rest are live; every other line is another unit's.
      const units = Arr.makeBy(20, (index) => ({ unit: index % 2 === 0 ? "unit_a" : "unit_b" }));
      const rolledAt = DateTime.formatIso(DateTime.makeUnsafe((T0 + 10) * 1000))
        .replaceAll(":", "-")
        .slice(0, -1);
      const log = yield* scene(
        {
          live: linesFrom(10, units.slice(10)),
          rolled: [[`access-${rolledAt}.log.gz`, linesFrom(0, units.slice(0, 10))]],
        },
        // Smaller than a line: every line straddles a chunk boundary.
        { chunkBytes: 97 },
      );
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

  it.effect("filters by time, status, method and path, and hides query credentials", () =>
    Effect.gen(function* () {
      const log = yield* scene({
        live: linesFrom(0, [
          { unit: "unit_a", uri: "/api/login?token=s3cret&next=/home", method: "POST" },
          { unit: "unit_a", uri: "/missing", status: 404 },
          { unit: "unit_a", uri: "/API/users?api_key=k&page=2", status: 502 },
          { unit: "unit_a", uri: "/healthz" },
          { uri: "/untagged" },
        ]),
      });
      const read = (query: Omit<AccessLog.Query, "limit">) =>
        Effect.map(log.read("unit_a", { limit: 50, ...query }), uris);
      const [failing, missing, posted, api, window] = yield* Effect.all(
        [
          read({ status: AccessLog.statusFilterOf("5xx") }),
          read({ status: AccessLog.statusFilterOf("404") }),
          read({ method: "post" }),
          read({ path: "/api" }),
          read({ since: (T0 + 1) * 1000, until: (T0 + 2) * 1000 }),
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
      assert.isUndefined(AccessLog.statusFilterOf("600"));
    }),
  );

  it.effect("hands back a cursor once it has scanned its budget, and reads on from it", () =>
    Effect.gen(function* () {
      const lines = Arr.makeBy(30, (index): Line => (index === 2 ? { unit: "unit_a" } : {}));
      const log = yield* scene(
        { live: linesFrom(0, lines) },
        { chunkBytes: 1024, scanBytes: 2048 },
      );
      const first = yield* log.read("unit_a", { limit: 10 });
      assert.deepStrictEqual(uris(first), []);
      let next = first.next;
      const found: Array<string> = [];
      for (let guard = 0; next !== null && guard < 20; guard += 1) {
        const page = yield* log.read("unit_a", { limit: 10, cursor: next });
        found.push(...uris(page));
        next = page.next;
      }
      assert.deepStrictEqual(found, ["/page/2"]);
    }),
  );

  it.effect("reads nothing when the gateway has never logged", () =>
    Effect.gen(function* () {
      const log = yield* AccessLog.make({ accessLog: "/nonexistent/alloco/access.log" });
      const page = yield* log.read("unit_a", { limit: 5 });
      assert.deepStrictEqual(page, { requests: [], next: null });
    }),
  );
});
