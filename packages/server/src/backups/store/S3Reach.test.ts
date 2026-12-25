import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientError, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import { NetAddress } from "effect/net";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { BackupStore, layerWith } from "./BackupStore.ts";
import * as S3Reach from "./S3Reach.ts";
import { s3, stubServer } from "./TestS3.ts";

const certificate = Effect.fnUntraced(function* (name: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const pem = yield* spawner.string(
    ChildProcess.make("openssl", [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-subj",
      `/CN=${name}`,
      "-addext",
      `subjectAltName=DNS:${name}`,
      "-keyout",
      "-",
    ]),
  );
  const split = pem.indexOf("-----BEGIN CERTIFICATE-----");
  assert.isAbove(split, 0);
  return { key: pem.slice(0, split), cert: pem.slice(split) };
});

it.live("pins HTTPS to the resolved IP and verifies the SNI name on a shared endpoint", () =>
  Effect.gen(function* () {
    const fallback = yield* certificate("default.test");
    const bucket = yield* certificate("bucket.test");
    const server = yield* BunHttpServer.make({
      hostname: "127.0.0.1",
      port: 0,
      tls: [fallback, { ...bucket, serverName: "bucket.test" }],
    });
    yield* server.serve(
      Effect.map(HttpServerRequest.HttpServerRequest, (request) =>
        HttpServerResponse.text(request.headers["host"] ?? ""),
      ),
    );
    const { address } = server;
    assert.ok(NetAddress.isInetAddress(address));
    const good = `https://bucket.test:${address.port}`;
    const bad = `https://mismatch.test:${address.port}`;
    const layer = S3Reach.httpClient([good, bad], {
      ca: fallback.cert + bucket.cert,
      lookup: () => Effect.succeed(["127.0.0.1"]),
    });
    yield* Effect.gen(function* () {
      const response = yield* HttpClient.get(good);
      assert.strictEqual(response.request.url, `https://127.0.0.1:${address.port}/`);
      const host = yield* response.text;
      assert.strictEqual(host, new URL(good).host);
      const error = yield* Effect.flip(HttpClient.get(bad));
      assert.propertyVal(error.cause, "code", "ERR_TLS_CERT_ALTNAME_INVALID");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
);

it.live("rejects blocked literals and mixed DNS answers before opening a socket", () =>
  Effect.gen(function* () {
    const stub = yield* stubServer;
    const port = new URL(stub.endpoint).port;
    const layer = S3Reach.httpClient([], {
      lookup: () => Effect.succeed(["192.168.1.1", "fd00::1", "fe80::1"]),
    });
    const reach = S3Reach.make([]);
    const hosts = [
      "127.0.0.1",
      "0.0.0.0",
      "169.254.169.254",
      "100.100.100.200",
      "224.0.0.1",
      "255.255.255.255",
      "[::1]",
      "[fe80::1]",
      "[fd00:ec2::254]",
      "[ff02::1]",
      "[::ffff:127.0.0.1]",
      "[::ffff:808:808]",
      "[64:ff9b::7f00:1]",
      "[2002:7f00:1::]",
      "mixed.test",
    ];
    yield* Effect.forEach(
      hosts,
      (host) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(HttpClient.get(`http://${host}:${port}/`));
          assert.include(error.message, "ALLOCO_S3_LOOPBACK_ORIGINS", host);
          if (host === "mixed.test") assert.include(error.message, "fe80::1");
          else assert.isDefined(reach.refusal(new URL(`http://${host}:${port}/`)), host);
        }),
      { concurrency: 1, discard: true },
    ).pipe(Effect.provide(layer));
    assert.strictEqual(stub.connections.opened, 0);
  }).pipe(Effect.scoped),
);

it.live("keeps IPv6 first and leaves redirects to loopback unfollowed", () =>
  Effect.gen(function* () {
    const target = yield* stubServer;
    const server = yield* BunHttpServer.make({ hostname: "::1", port: 0 });
    yield* server.serve(
      Effect.succeed(HttpServerResponse.redirect(target.endpoint, { status: 307 })),
    );
    const { address } = server;
    assert.ok(NetAddress.isInetAddress(address));
    const ipv4 = yield* BunHttpServer.make({ hostname: "127.0.0.1", port: address.port });
    yield* ipv4.serve(Effect.succeed(HttpServerResponse.text("IPv4")));
    const origin = `http://bucket.test:${address.port}`;
    const response = yield* HttpClient.get(origin).pipe(
      Effect.provide(
        S3Reach.httpClient([origin], { lookup: () => Effect.succeed(["::1", "127.0.0.1"]) }),
      ),
    );
    assert.strictEqual(response.request.url, `http://[::1]:${address.port}/`);
    assert.strictEqual(response.status, 307);
    assert.strictEqual(target.connections.opened, 0);
  }).pipe(Effect.scoped),
);

it.live(
  "tries the next address after connection refusal and reports the original bucket on failure",
  () =>
    Effect.gen(function* () {
      const stub = yield* stubServer;
      const origin = stub.endpoint.replace("127.0.0.1", "bucket.test");
      const get = (addresses: string[]) =>
        HttpClient.get(origin).pipe(
          Effect.provide(S3Reach.httpClient([origin], { lookup: () => Effect.succeed(addresses) })),
        );
      const failed = yield* Effect.flip(get(["127.0.0.2"]));
      assert.include(failed.message, origin);
      assert.propertyVal(failed.cause, "code", "ECONNREFUSED");
      const response = yield* get(["127.0.0.2", "127.0.0.1"]);
      assert.strictEqual(response.request.url, stub.endpoint);
      assert.lengthOf(stub.requests, 1);
    }).pipe(Effect.scoped),
);

it.live("retries temporary Bun DNS failures before sending a signed request", () =>
  Effect.gen(function* () {
    const stub = yield* stubServer;
    const endpoint = stub.endpoint.replace("127.0.0.1", "bucket.test");
    let attempts = 0;
    const client = S3Reach.httpClient([endpoint], {
      lookup: (_, request) => {
        attempts += 1;
        if (attempts === 4) return Effect.succeed(["127.0.0.1"]);
        const cause = Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "DNS_EAI_AGAIN" });
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause }),
          }),
        );
      },
    });
    const store = layerWith(
      { attempts: 4, retryDelay: Duration.millis(1) },
      S3Reach.make([endpoint]),
    ).pipe(Layer.provide(client));
    yield* Effect.flatMap(BackupStore, (backups) =>
      backups.head(s3({ endpoint }), "missing.tar"),
    ).pipe(Effect.provide(store));
    assert.strictEqual(attempts, 4);
    assert.lengthOf(stub.requests, 1);
  }).pipe(Effect.scoped),
);
