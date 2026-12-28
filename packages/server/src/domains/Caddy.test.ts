import * as NodeHttp from "node:http";

import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as Caddy from "./Caddy.ts";
import * as CloudflareIps from "./CloudflareIps.ts";
import * as TestCloudflare from "./TestCloudflare.ts";

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly contentType: string;
  readonly body: string;
}

interface Reply {
  readonly status: number;
  readonly body: string;
  /** Sends the headers and the body so far, then never finishes. */
  readonly stall?: true;
}

/** A scripted Caddy admin API on a unix socket: each test answers the calls it expects. */
const mockAdmin = Effect.fn("CaddyTest.mockAdmin")(function* (route: (call: Seen) => Reply) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-caddy-" });
  const socketPath = `${directory}/admin.sock`;
  const seen: Array<Seen> = [];
  const stalled = yield* Queue.unbounded<Seen>();
  const server = NodeHttp.createServer((request, response) => {
    const parts: Array<Buffer> = [];
    request.on("data", (part: Buffer) => parts.push(part));
    request.on("end", () => {
      const call: Seen = {
        method: request.method ?? "",
        path: request.url ?? "",
        contentType: request.headers["content-type"] ?? "",
        body: Buffer.concat(parts).toString("utf8"),
      };
      seen.push(call);
      const reply = route(call);
      response.writeHead(reply.status, { "Content-Type": "application/json" });
      if (reply.stall === true) {
        response.write(reply.body);
        Queue.offerUnsafe(stalled, call);
      } else {
        response.end(reply.body);
      }
    });
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(socketPath, () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  );
  return { socketPath, seen, stalled };
});

const liveCaddy = (socketPath: string, options: Omit<Caddy.CaddyOptions, "socketPath"> = {}) =>
  Effect.map(Layer.build(Caddy.layer({ ...options, socketPath })), Context.get(Caddy.Caddy));

const CONFIG = '{"admin":{"listen":"unix//run/caddy.sock"},"apps":{}}';

layer(BunFileSystem.layer, { buildPerTest: true })("domains/Caddy", (it) => {
  it.effect("loads a whole config as JSON over the socket", () =>
    Effect.gen(function* () {
      const admin = yield* mockAdmin(() => ({ status: 200, body: "" }));
      const caddy = yield* liveCaddy(admin.socketPath);
      yield* caddy.load(Redacted.make(CONFIG));
      assert.deepStrictEqual(admin.seen, [
        { method: "POST", path: "/load", contentType: "application/json", body: CONFIG },
      ]);
    }),
  );

  it.effect("tells a refused config from a failing gateway and an absent one", () =>
    Effect.gen(function* () {
      const admin = yield* mockAdmin((call) =>
        call.body === "{}"
          ? { status: 500, body: '{"error":"internal"}' }
          : { status: 400, body: '{"error":"loading config: unknown module apps.nope"}' },
      );
      const caddy = yield* liveCaddy(admin.socketPath);
      const refused = yield* Effect.flip(caddy.load(Redacted.make('{"apps":{"nope":{}}}')));
      assert.deepInclude(refused, {
        _tag: "CaddyRejected",
        status: 400,
        detail: "loading config: unknown module apps.nope",
      });
      const failed = yield* Effect.flip(caddy.load(Redacted.make("{}")));
      assert.deepInclude(failed, { _tag: "CaddyError", status: 500, detail: "internal" });

      const fs = yield* FileSystem.FileSystem;
      const empty = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-caddy-" });
      const absent = yield* liveCaddy(`${empty}/admin.sock`);
      const offline = yield* Effect.flip(absent.load(Redacted.make(CONFIG)));
      assert.strictEqual(offline._tag, "CaddyOffline");
    }),
  );

  it.effect("times out an answer whose body stalls after its headers", () =>
    Effect.gen(function* () {
      const admin = yield* mockAdmin(() => ({ status: 200, body: '{"apps":', stall: true }));
      const caddy = yield* liveCaddy(admin.socketPath, { timeout: Duration.seconds(5) });
      const loading = yield* Effect.forkChild(Effect.flip(caddy.load(Redacted.make(CONFIG))), {
        startImmediately: true,
      });
      yield* Queue.take(admin.stalled);
      yield* TestClock.adjust("5 seconds");
      const error = yield* Fiber.join(loading);
      assert.strictEqual(error._tag, "CaddyOffline");
      assert.strictEqual(
        error.message,
        "the gateway's admin socket did not answer during load: no answer in 5s",
      );
    }),
  );

  it.effect("refuses answers larger than it reads, success and refusal alike", () =>
    Effect.gen(function* () {
      const big = `{"pad":"${"x".repeat(128 * 1024)}"}`;
      const admin = yield* mockAdmin((call) =>
        call.body === "{}" ? { status: 200, body: big } : { status: 400, body: big },
      );
      const caddy = yield* liveCaddy(admin.socketPath);
      const tooBig = yield* Effect.flip(caddy.load(Redacted.make("{}")));
      assert.deepInclude(tooBig, {
        _tag: "CaddyError",
        detail: "the answer is larger than 65536 bytes",
      });
      const refused = yield* Effect.flip(caddy.load(Redacted.make(CONFIG)));
      assert.deepInclude(refused, { _tag: "CaddyRejected", status: 400, detail: "HTTP 400" });
    }),
  );

  it.effect("reads back the config Caddy runs, and none when it answers null", () =>
    Effect.gen(function* () {
      let running = "null\n";
      const admin = yield* mockAdmin((call) =>
        call.method === "GET" && call.path === "/config/"
          ? { status: 200, body: running }
          : { status: 404, body: '{"error":"not found"}' },
      );
      const caddy = yield* liveCaddy(admin.socketPath);
      const none = yield* caddy.running;
      assert.isTrue(Option.isNone(none));
      running = `${CONFIG}\n`;
      const some = yield* caddy.running;
      assert.strictEqual(Option.getOrUndefined(Option.map(some, Redacted.value)), `${CONFIG}\n`);
    }),
  );

  it("tells a name's last issuance failure from Caddy's log, cleared by a success", () => {
    const line = (fields: Record<string, string>) =>
      Object.entries({ level: "info", ...fields })
        .map(([key, value]) => `"${key}":"${value}"`)
        .join(",")
        .replace(/^(.*)$/u, "{$1}");
    const failed = line({
      level: "error",
      logger: "tls.obtain",
      msg: "could not get certificate from issuer",
      identifier: "bad.example.com",
      error: "HTTP 400 urn:ietf:params:acme:error:rejectedIdentifier",
    });
    const obtained = line({
      logger: "tls.obtain",
      msg: "certificate obtained successfully",
      identifier: "bad.example.com",
    });
    const other = line({
      level: "error",
      msg: "could not get certificate from issuer",
      identifier: "ok.example.com",
      error: "elsewhere",
    });
    assert.strictEqual(
      Caddy.lastIssuanceFailure([failed, other, "not json"], "bad.example.com"),
      "HTTP 400 urn:ietf:params:acme:error:rejectedIdentifier",
    );
    assert.isUndefined(Caddy.lastIssuanceFailure([failed, obtained], "bad.example.com"));
    assert.isUndefined(Caddy.lastIssuanceFailure([other], "bad.example.com"));
    // A renewal that worked clears an older failure too.
    const renewed = line({
      logger: "tls.renew",
      msg: "certificate renewed successfully",
      identifier: "bad.example.com",
    });
    assert.isUndefined(Caddy.lastIssuanceFailure([failed, renewed], "bad.example.com"));
  });

  it.effect("refuses to call Caddy from inside a write transaction", () =>
    Effect.gen(function* () {
      const admin = yield* mockAdmin(() => ({ status: 200, body: "" }));
      const caddy = yield* liveCaddy(admin.socketPath);
      const exit = yield* caddy
        .load(Redacted.make(CONFIG))
        .pipe(TxScope.insideWriteTx, Effect.exit);
      assert.isTrue(Exit.hasDies(exit));
      assert.deepStrictEqual(admin.seen, []);
    }),
  );
});

describe("domains/Cloudflare", () => {
  layer(TestCloudflare.layer(), { buildPerTest: true })((it) => {
    it.effect("fetches both published lists", () =>
      Effect.gen(function* () {
        const cloudflare = yield* CloudflareIps.CloudflareIps;
        const ranges = yield* cloudflare.fetchRanges;
        assert.deepStrictEqual(ranges, { v4: TestCloudflare.V4, v6: TestCloudflare.V6 });
      }),
    );
  });

  const { V4_URL, V6_URL } = TestCloudflare;
  it.effect.each([
    {
      name: "one malformed line",
      url: V6_URL,
      status: 200,
      body: "2400:cb00::/32\n2606:4700::/129\n",
      detail: '"2606:4700::/129" is not a network CIDR',
    },
    { name: "an empty list", url: V4_URL, status: 200, body: "\n \n", detail: "the list is empty" },
    { name: "an error answer", url: V6_URL, status: 503, body: "busy", detail: "HTTP 503" },
    {
      name: "an oversized list",
      url: V4_URL,
      status: 200,
      body: "173.245.48.0/20\n".repeat(8192),
      detail: "the answer is larger than 65536 bytes",
    },
  ])("refuses $name", ({ url, status, body, detail }) =>
    Effect.gen(function* () {
      const cloudflare = yield* CloudflareIps.CloudflareIps;
      const error = yield* Effect.flip(cloudflare.fetchRanges);
      assert.deepStrictEqual({ url: error.url, detail: error.detail }, { url, detail });
    }).pipe(
      Effect.provide(
        TestCloudflare.layer({
          [V4_URL]: { status: 200, body: "173.245.48.0/20\n" },
          [V6_URL]: { status: 200, body: "2400:cb00::/32\n" },
          [url]: { status, body },
        }),
      ),
    ),
  );

  it("parses network CIDRs strictly and tells which addresses they hold", () => {
    const valid = [
      "0.0.0.0/0",
      "10.42.0.0/16",
      "2400:cb00::/32",
      "::/0",
      "2a06:98c0::/29",
      "::ffff:1.2.3.4/128",
    ];
    const invalid = [
      "10.042.0.0/16",
      "256.0.0.0/8",
      "10.0.0.0/33",
      "10.0.0.0",
      "10.0.0.0/8/8",
      "2400:::/32",
      "1:2:3:4:5:6:7:8:9/128",
      "::ffff:1.2.3/128",
      "::ffff:1.2.3.400/128",
      "1.2.3.4::/128",
      "1:2:3:4:5:6:7:1.2.3.4/128",
      "10.0.0.0/08",
    ];
    for (const cidr of valid) assert.isDefined(CloudflareIps.parseCidr(cidr), cidr);
    for (const cidr of invalid) assert.isUndefined(CloudflareIps.parseCidr(cidr), cidr);
    const edge = [...TestCloudflare.V4, ...TestCloudflare.V6];
    assert.isTrue(CloudflareIps.contains(edge, "173.245.63.255"));
    assert.isFalse(CloudflareIps.contains(edge, "173.245.64.0"));
    assert.isTrue(CloudflareIps.contains(edge, "2606:4700:0:1::7"));
    assert.isTrue(CloudflareIps.contains(edge, "2606:4700:0:1:0:0:0:7"), "eight groups, no `::`");
    assert.isFalse(CloudflareIps.contains(edge, "2606:4701::1"));
    assert.isFalse(CloudflareIps.contains(edge, "not an address"));
    assert.isTrue(CloudflareIps.contains(["2001:db8::c000:200/127"], "2001:db8::192.0.2.1"));
    assert.deepStrictEqual(CloudflareIps.parseList("2400:CB00::/32\n", "v6"), ["2400:cb00::/32"]);
    assert.strictEqual(
      CloudflareIps.parseList("10.0.0.0/8", "v6"),
      '"10.0.0.0/8" is not an IPv6 network',
    );
  });
});
