import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpServerRequest, HttpServerResponse } from "effect/http";
import { NetAddress } from "effect/net";

import * as S3Reach from "./S3Reach.ts";
import * as Certificates from "./TestCertificates.ts";
import { stubServer } from "./TestS3.ts";

it.live("connects to the address it checked, and still verifies the bucket's name", () =>
  Effect.gen(function* () {
    const server = yield* BunHttpServer.make({
      hostname: "127.0.0.1",
      port: 0,
      tls: [Certificates.DEFAULT, { ...Certificates.BUCKET, serverName: "bucket.test" }],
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
      ca: Certificates.DEFAULT.cert + Certificates.BUCKET.cert,
      lookup: () => Promise.resolve(["127.0.0.1"]),
    });
    yield* Effect.gen(function* () {
      const response = yield* HttpClient.get(good);
      assert.strictEqual(response.request.url, `https://127.0.0.1:${address.port}/`);
      const said = yield* response.text;
      assert.strictEqual(said, new URL(good).host);
      const error = yield* Effect.flip(HttpClient.get(bad));
      assert.propertyVal(error.cause, "code", "ERR_TLS_CERT_ALTNAME_INVALID");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
);

const ANSWERS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "loopback.test": ["127.0.0.1"],
  // One bad answer among good ones is enough.
  "mixed.test": ["192.168.1.1", "fd00::1", "fe80::1"],
  "project.test": ["10.43.0.9"],
  "refusing.test": ["127.0.0.2", "127.0.0.1"],
};
const lookup = (hostname: string) => Promise.resolve(ANSWERS[hostname] ?? []);
const projectNetworks = ["10.43.0.0/16", "fd0a:42:1::/48"];

it.live.each([
  "127.0.0.1",
  "0.0.0.0",
  "169.254.169.254",
  "100.100.100.200",
  "224.0.0.1",
  "255.255.255.255",
  "[::1]",
  "[::]",
  "[fe80::1]",
  "[fd00:ec2::254]",
  "[ff02::1]",
  "[::ffff:127.0.0.1]",
  "[::ffff:808:808]",
  "[64:ff9b::7f00:1]",
  "[2002:7f00:1::]",
  "10.43.0.9",
  "[fd0a:42:1::9]",
  "loopback.test",
  "mixed.test",
  "project.test",
])("refuses %s before opening a connection", (host) =>
  Effect.gen(function* () {
    const stub = yield* stubServer;
    const { port } = new URL(stub.endpoint);
    // An allowed origin on the same host allows no other port.
    const layer = S3Reach.httpClient([`http://${host}:1`], { projectNetworks, lookup });
    const error = yield* HttpClient.get(`http://${host}:${port}/`).pipe(
      Effect.flip,
      Effect.provide(layer),
    );
    assert.strictEqual(error.reason._tag, "InvalidUrlError");
    assert.include(error.message, "ALLOCO_S3_LOOPBACK_ORIGINS");
    assert.strictEqual(stub.connections.opened, 0);
  }).pipe(Effect.scoped),
);

it.live("reaches an allowed origin, past an address that refuses, and follows no redirect", () =>
  Effect.gen(function* () {
    const target = yield* stubServer;
    const server = yield* BunHttpServer.make({ hostname: "127.0.0.1", port: 0 });
    yield* server.serve(
      Effect.succeed(HttpServerResponse.redirect(target.endpoint, { status: 307 })),
    );
    const { address } = server;
    assert.ok(NetAddress.isInetAddress(address));
    const origin = `http://refusing.test:${address.port}`;
    const response = yield* HttpClient.get(origin).pipe(
      Effect.provide(S3Reach.httpClient([origin], { lookup })),
    );
    assert.strictEqual(response.request.url, `http://127.0.0.1:${address.port}/`);
    assert.strictEqual(response.status, 307);
    assert.strictEqual(target.connections.opened, 0);
  }).pipe(Effect.scoped),
);
