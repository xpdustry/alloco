import * as NodeHttp from "node:http";

import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { freePort } from "@alloco/core/http/TestPorts.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";

import * as FakeNode from "#FakeNode.ts";

const PANEL = "<!doctype html><title>panel</title>";

const Origin = Context.Reference<string>("alloco/app/Paths.test/Origin", {
  defaultValue: () => "",
});

const node = Layer.effect(
  Origin,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const port = yield* freePort;
    const dataDir = yield* FakeNode.tempDataDir;
    const panelDir = `${dataDir}/panel`;
    yield* fs.makeDirectory(`${panelDir}/assets`, { recursive: true });
    yield* fs.writeFileString(`${panelDir}/index.html`, PANEL);
    yield* fs.writeFileString(`${panelDir}/assets/app.js`, "export {};");
    yield* Layer.build(FakeNode.layer({ port, dataDir, panelDir }));
    return `http://127.0.0.1:${port}`;
  }),
).pipe(Layer.provideMerge(TestStore.platform), Layer.provideMerge(Client.layer));

const send = Effect.fn("send")(function* (
  method: "GET" | "POST",
  path: string,
  headers: Readonly<Record<string, string>> = {},
  body?: string,
) {
  const origin = yield* Origin;
  // Bun fetch collapses a leading double slash before sending the request.
  if (path.startsWith("//")) {
    return yield* Effect.callback<{
      status: number;
      type: string;
      cache: string | undefined;
      text: string;
    }>((resume) => {
      const request = NodeHttp.request(origin, { path, method, headers }, (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          text += chunk;
        });
        response.once("end", () =>
          resume(
            Effect.succeed({
              status: response.statusCode ?? 0,
              type: response.headers["content-type"] ?? "",
              cache: response.headers["cache-control"],
              text,
            }),
          ),
        );
      });
      request.once("error", (error) => resume(Effect.die(error)));
      request.end(body);
      return Effect.sync(() => request.destroy());
    });
  }
  const client = yield* HttpClient.HttpClient;
  const request = HttpClientRequest.make(method)(`${origin}${path}`).pipe(
    HttpClientRequest.setHeaders(headers),
    body === undefined ? (same) => same : HttpClientRequest.bodyText(body, "application/json"),
  );
  const response = yield* client.execute(request);
  return {
    status: response.status,
    type: response.headers["content-type"] ?? "",
    cache: response.headers["cache-control"],
    text: yield* response.text,
  };
});

/** Every spelling the router would once have taken for `/v1/mcp` and `/v1/live`. */
const SPELLINGS = (path: string) => {
  const [, version = "", rest = ""] = /^\/(v1)\/(.+)$/u.exec(path) ?? [];
  return [
    `${path}/`,
    `/${version}//${rest}`,
    `/${path}`,
    path.toUpperCase(),
    `/${version}/${rest.toUpperCase()}`,
    `/${version}/%${rest.charCodeAt(0).toString(16)}${rest.slice(1)}`,
    `/%76${version.slice(1)}/${rest}`,
    `${path};x=y`,
  ];
};

layer(node, { excludeTestServices: true })("labs/node/Paths", (it) => {
  it.effect("answers any other spelling of an API path with the API's 404", () =>
    Effect.gen(function* () {
      const origin = yield* Origin;
      const signedIn = yield* send(
        "POST",
        "/v1/auth/login",
        { origin },
        '{"username":"admin","password":"alloco-fake-admin"}',
      );
      assert.strictEqual(signedIn.status, 200, signedIn.text);
      for (const spelled of [...SPELLINGS("/v1/mcp"), ...SPELLINGS("/v1/live")]) {
        const method = spelled.toLowerCase().includes("mcp") ? "POST" : "GET";
        // As a browser asks, so the panel would answer with its page if it took the path.
        const sent = yield* send(
          method,
          spelled,
          { origin, accept: "text/html, */*" },
          method === "POST" ? "{}" : undefined,
        );
        assert.strictEqual(sent.status, 404, `${method} ${spelled}: ${sent.text}`);
        assert.notInclude(sent.text, PANEL, spelled);
        assert.notInclude(sent.type, "text/html", spelled);
      }
      const healthy = yield* send("GET", "/v1/live");
      assert.strictEqual(healthy.status, 200);
      assert.strictEqual(healthy.cache, "no-store");
    }),
  );

  it.effect("still serves the panel's deep links and assets, and percent-encoded IDs", () =>
    Effect.gen(function* () {
      const origin = yield* Origin;
      for (const path of ["/", "/account", "/account/tokens/tok_abc123", "/fleet?x=y"]) {
        const sent = yield* send("GET", path, { accept: "text/html" });
        assert.strictEqual(sent.status, 200, path);
        assert.strictEqual(sent.text, PANEL, path);
        // Asked again after an update, or it would load the previous build's assets, now gone.
        assert.strictEqual(sent.cache, "no-cache", path);
      }
      const asset = yield* send("GET", "/assets/app.js");
      assert.strictEqual(asset.status, 200);
      assert.strictEqual(asset.text, "export {};");
      assert.strictEqual(asset.cache, "public, max-age=31536000, immutable");
      const gone = yield* send("GET", "/assets/previous-build.js");
      assert.strictEqual(gone.status, 404);
      const client = yield* HttpClient.HttpClient;
      const login = yield* client.execute(
        HttpClientRequest.post(`${origin}/v1/auth/login`).pipe(
          HttpClientRequest.setHeader("origin", origin),
          HttpClientRequest.bodyText(
            '{"username":"admin","password":"alloco-fake-admin"}',
            "application/json",
          ),
        ),
      );
      const cookie = (login.headers["set-cookie"] ?? "").split(";")[0] ?? "";
      const orgs = yield* send("GET", "/v1/orgs", { cookie });
      const org = /"id":"(org_[0-9a-z]+)"/u.exec(orgs.text)?.[1] ?? "";
      assert.notStrictEqual(org, "", orgs.text);
      const plain = yield* send("GET", `/v1/orgs/${org}/projects`, { cookie });
      const encoded = org.replace(/./gu, (char) => `%${char.charCodeAt(0).toString(16)}`);
      const spelled = yield* send("GET", `/v1/orgs/${encoded}/projects`, { cookie });
      assert.strictEqual(plain.status, 200, plain.text);
      assert.strictEqual(spelled.status, 200, spelled.text);
      assert.strictEqual(spelled.text, plain.text);
    }),
  );
});
