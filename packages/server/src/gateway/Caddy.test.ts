import * as NodeHttp from "node:http";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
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

import * as TxScope from "#locks/TxScope.ts";

import * as Caddy from "./Caddy.ts";
import * as Cloudflare from "./Cloudflare.ts";
import * as FakeCaddy from "./FakeCaddy.ts";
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

layer(NodeFileSystem.layer, { buildPerTest: true })("gateway/Caddy", (it) => {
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

layer(FakeCaddy.layer(), { buildPerTest: true })("gateway/FakeCaddy", (it) => {
  it.effect("keeps what it took, skips identical loads, and refuses while away or told to", () =>
    Effect.gen(function* () {
      const caddy = yield* Caddy.Caddy;
      const control = yield* FakeCaddy.FakeCaddyControl;
      yield* caddy.load(Redacted.make('{"apps":{}}'));
      yield* caddy.load(Redacted.make('{"apps":{}}'));
      yield* control.rejectWhen(() => "unknown module");
      const refused = yield* Effect.flip(caddy.load(Redacted.make('{"apps":{"x":{}}}')));
      assert.strictEqual(refused._tag, "CaddyRejected");
      yield* control.rejectWhen(undefined);
      yield* control.setOffline(true);
      const away = yield* Effect.flip(caddy.load(Redacted.make('{"apps":{"y":{}}}')));
      assert.strictEqual(away._tag, "CaddyOffline");
      yield* control.setOffline(false);

      const outcomes = yield* Effect.forEach(
        Arr.range(1, 4),
        () => Effect.map(control.nextAttempt, (attempt) => attempt.outcome),
        { concurrency: 1 },
      );
      assert.deepStrictEqual(outcomes, ["applied", "unchanged", "rejected", "offline"]);
      const applied = yield* control.applied;
      assert.deepStrictEqual(applied, [{ apps: {} }]);
      const attempts = yield* control.attempts;
      assert.strictEqual(attempts, 4);
    }),
  );

  it.effect("runs a load whose reply it lost, hangs while unresponsive, forgets on restart", () =>
    Effect.gen(function* () {
      const caddy = yield* Caddy.Caddy;
      const control = yield* FakeCaddy.FakeCaddyControl;
      const running = Effect.map(caddy.running, Option.map(Redacted.value));
      yield* control.loseReplyWhen(() => "the connection broke");
      const lost = yield* Effect.flip(caddy.load(Redacted.make('{"apps":{"a":{}}}')));
      assert.strictEqual(lost._tag, "CaddyOffline");
      const runs3 = yield* running;
      assert.deepStrictEqual(runs3, Option.some('{"apps":{"a":{}}}'));
      yield* control.loseReplyWhen(undefined);

      yield* control.setUnresponsive(true);
      const reading = yield* Effect.forkChild(Effect.flip(caddy.running), {
        startImmediately: true,
      });
      yield* TestClock.adjust("30 seconds");
      const silent = yield* Fiber.join(reading);
      assert.strictEqual(silent._tag, "CaddyOffline");

      yield* control.resume;
      const runs2 = yield* running;
      assert.deepStrictEqual(runs2, Option.some('{"apps":{"a":{}}}'), "autosave");
      yield* control.restart;
      const runs = yield* running;
      assert.deepStrictEqual(runs, Option.none());
    }),
  );

  it.effect("holds a load after Caddy acted on it, until released", () =>
    Effect.gen(function* () {
      const caddy = yield* Caddy.Caddy;
      const control = yield* FakeCaddy.FakeCaddyControl;
      yield* control.hold;
      const held = yield* Effect.forkChild(caddy.load(Redacted.make('{"held":true}')), {
        startImmediately: true,
      });
      yield* control.nextStart;
      const during = yield* control.applied;
      assert.deepStrictEqual(during, [{ held: true }], "Caddy runs it before it answers");
      yield* control.release;
      yield* Fiber.join(held);
      const answered = yield* control.nextAttempt;
      assert.strictEqual(answered.outcome, "applied");
    }),
  );
});

describe("gateway/Cloudflare", () => {
  layer(TestCloudflare.layer(), { buildPerTest: true })((it) => {
    it.effect("fetches both published lists", () =>
      Effect.gen(function* () {
        const cloudflare = yield* Cloudflare.Cloudflare;
        const ranges = yield* cloudflare.fetchRanges;
        assert.deepStrictEqual(ranges, { v4: TestCloudflare.V4, v6: TestCloudflare.V6 });
      }),
    );
  });

  layer(
    TestCloudflare.layer({
      [TestCloudflare.V4_URL]: { status: 200, body: "173.245.48.0/20\n" },
      [TestCloudflare.V6_URL]: { status: 200, body: "2400:cb00::/32\n2606:4700::/129\n" },
    }),
    { buildPerTest: true },
  )((it) => {
    it.effect("refuses a list with one malformed line rather than trusting part of it", () =>
      Effect.gen(function* () {
        const cloudflare = yield* Cloudflare.Cloudflare;
        const error = yield* Effect.flip(cloudflare.fetchRanges);
        assert.deepStrictEqual(
          { url: error.url, detail: error.detail },
          { url: TestCloudflare.V6_URL, detail: '"2606:4700::/129" is not a network CIDR' },
        );
      }),
    );
  });

  layer(
    TestCloudflare.layer({
      [TestCloudflare.V4_URL]: { status: 200, body: "\n \n" },
      [TestCloudflare.V6_URL]: { status: 200, body: "2400:cb00::/32\n" },
    }),
    { buildPerTest: true },
  )((it) => {
    it.effect("refuses an empty list", () =>
      Effect.gen(function* () {
        const cloudflare = yield* Cloudflare.Cloudflare;
        const error = yield* Effect.flip(cloudflare.fetchRanges);
        assert.strictEqual(error.detail, "the list is empty");
      }),
    );
  });

  layer(
    TestCloudflare.layer({
      [TestCloudflare.V4_URL]: { status: 200, body: "173.245.48.0/20\n" },
      [TestCloudflare.V6_URL]: { status: 503, body: "busy" },
    }),
    { buildPerTest: true },
  )((it) => {
    it.effect("refuses an error answer", () =>
      Effect.gen(function* () {
        const cloudflare = yield* Cloudflare.Cloudflare;
        const error = yield* Effect.flip(cloudflare.fetchRanges);
        assert.deepStrictEqual(
          { url: error.url, detail: error.detail },
          { url: TestCloudflare.V6_URL, detail: "HTTP 503" },
        );
      }),
    );
  });

  layer(
    TestCloudflare.layer({
      [TestCloudflare.V4_URL]: { status: 200, body: "173.245.48.0/20\n".repeat(8192) },
      [TestCloudflare.V6_URL]: { status: 200, body: "2400:cb00::/32\n" },
    }),
    { buildPerTest: true },
  )((it) => {
    it.effect("refuses a list far larger than Cloudflare publishes before reading it all", () =>
      Effect.gen(function* () {
        const cloudflare = yield* Cloudflare.Cloudflare;
        const error = yield* Effect.flip(cloudflare.fetchRanges);
        assert.deepStrictEqual(
          { url: error.url, detail: error.detail },
          { url: TestCloudflare.V4_URL, detail: "the answer is larger than 65536 bytes" },
        );
      }),
    );
  });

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
    for (const cidr of valid) assert.isDefined(Cloudflare.parseCidr(cidr), cidr);
    for (const cidr of invalid) assert.isUndefined(Cloudflare.parseCidr(cidr), cidr);
    const edge = [...TestCloudflare.V4, ...TestCloudflare.V6];
    assert.isTrue(Cloudflare.contains(edge, "173.245.63.255"));
    assert.isFalse(Cloudflare.contains(edge, "173.245.64.0"));
    assert.isTrue(Cloudflare.contains(edge, "2606:4700:0:1::7"));
    assert.isTrue(Cloudflare.contains(edge, "2606:4700:0:1:0:0:0:7"), "eight groups, no `::`");
    assert.isFalse(Cloudflare.contains(edge, "2606:4701::1"));
    assert.isFalse(Cloudflare.contains(edge, "not an address"));
    assert.isTrue(Cloudflare.contains(["2001:db8::c000:200/127"], "2001:db8::192.0.2.1"));
    assert.deepStrictEqual(Cloudflare.parseList("2400:CB00::/32\n", "v6"), ["2400:cb00::/32"]);
    assert.strictEqual(
      Cloudflare.parseList("10.0.0.0/8", "v6"),
      '"10.0.0.0/8" is not an IPv6 network',
    );
  });
});
