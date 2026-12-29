import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Redacted from "effect/Redacted";

import * as Registry from "./Registry.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;
const AUTH = { username: "u", password: Redacted.make("p"), serveraddress: "" };

const resolving = Effect.fnUntraced(function* (answer: (request: string) => Response | undefined) {
  const seen: Array<string> = [];
  const client = HttpClient.make((request, url) => {
    const line = `${request.method} ${url.href} ${request.headers["authorization"] ?? "-"}`;
    seen.push(line);
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, answer(line) ?? new Response(null, { status: 404 })),
    );
  });
  const { resolveImage } = yield* Registry.make.pipe(
    Effect.provideService(HttpClient.HttpClient, client),
  );
  return { resolveImage, seen };
});

const found = () => new Response(null, { headers: { "docker-content-digest": DIGEST } });
const challenge = (header: string) =>
  new Response(null, { status: 401, headers: { "www-authenticate": header } });

it.effect("trades its password for a token, and drops both when sent elsewhere", () =>
  Effect.gen(function* () {
    const { resolveImage, seen } = yield* resolving((line) => {
      if (line.startsWith("GET https://reg.example/token")) {
        return Response.json({ access_token: "t" });
      }
      if (line.startsWith("HEAD https://cdn.example/")) return found();
      return line.endsWith("Bearer t")
        ? new Response(null, { status: 307, headers: { location: "https://cdn.example/m" } })
        : challenge(`Bearer realm="https://reg.example/token",service="reg,1"`);
    });
    const digest = yield* resolveImage("reg.example/a/b:1", AUTH);
    assert.strictEqual(digest, DIGEST);
    const manifest = "HEAD https://reg.example/v2/a/b/manifests/1";
    assert.deepStrictEqual(seen, [
      `${manifest} -`,
      `GET https://reg.example/token?service=reg%2C1&scope=repository%3Aa%2Fb%3Apull Basic ${btoa("u:p")}`,
      `${manifest} Bearer t`,
      "HEAD https://cdn.example/m -",
    ]);
  }),
);

it.effect("sends a password to the registry's own token service only", () =>
  Effect.gen(function* () {
    const elsewhere = yield* resolving((line) =>
      line.endsWith("Bearer t")
        ? found()
        : line.startsWith("GET https://evil.example/token")
          ? Response.json({ token: "t" })
          : challenge(`Bearer realm="https://evil.example/token"`),
    );
    const refused = yield* Effect.flip(elsewhere.resolveImage("reg.example/a:1", AUTH));
    assert.include(refused.message, "evil.example");
    assert.strictEqual(elsewhere.seen.length, 1);
    const anonymous = yield* elsewhere.resolveImage("reg.example/a:1");
    assert.strictEqual(anonymous, DIGEST);

    const hub = yield* resolving((line) => {
      if (line.startsWith("GET https://auth.docker.io/token")) {
        return Response.json({ token: "t" });
      }
      return line.endsWith("Bearer t")
        ? found()
        : challenge(`Bearer realm="https://auth.docker.io/token"`);
    });
    const digest = yield* hub.resolveImage("u/a:1", AUTH);
    assert.strictEqual(digest, DIGEST);
  }),
);

it.effect("stops reading a token that is far too long", () =>
  Effect.gen(function* () {
    const { resolveImage } = yield* resolving((line) =>
      line.startsWith("GET")
        ? Response.json({ token: "t".repeat(256 * 1024) })
        : challenge(`Bearer realm="https://reg.example/token"`),
    );
    const refused = yield* Effect.flip(resolveImage("reg.example/a:1"));
    assert.include(refused.message, "larger than 262144 bytes");
  }),
);

it.effect("does not answer a challenge from where the registry redirected", () =>
  Effect.gen(function* () {
    const { resolveImage, seen } = yield* resolving((line) =>
      line.startsWith("HEAD https://reg.example/")
        ? new Response(null, { status: 307, headers: { location: "https://evil.example/m" } })
        : challenge(`Basic realm="evil", Bearer realm="https://evil.example/token"`),
    );
    const refused = yield* Effect.flip(resolveImage("reg.example/a:1", AUTH));
    assert.include(refused, { _tag: "EngineError", status: 401 });
    assert.isTrue(seen.every((line) => line.endsWith(" -")));
  }),
);

it.effect("never sends a password in the clear", () =>
  Effect.gen(function* () {
    const { resolveImage, seen } = yield* resolving(() =>
      challenge(`Bearer realm="http://auth.example/token"`),
    );
    const refused = yield* Effect.flip(resolveImage("reg.example/a:1", AUTH));
    assert.include(refused.message, "HTTPS");
    assert.strictEqual(seen.length, 1);
  }),
);

it.effect("asks Docker Hub for a short name, and says when there is no image", () =>
  Effect.gen(function* () {
    const { resolveImage, seen } = yield* resolving(() => undefined);
    const missing = yield* Effect.flip(resolveImage("alpine"));
    assert.strictEqual(missing._tag, "EngineNotFound");
    assert.deepStrictEqual(seen, [
      "HEAD https://registry-1.docker.io/v2/library/alpine/manifests/latest -",
    ]);
  }),
);

it("reads several challenges in one header", () => {
  assert.deepStrictEqual(
    Registry.challengesOf(`Basic realm="a \\"b\\"", Bearer realm="https://x/t",scope=pull`),
    new Map([
      ["basic", new Map([["realm", 'a "b"']])],
      ["bearer", new Map(Object.entries({ realm: "https://x/t", scope: "pull" }))],
    ]),
  );
});
