import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";

import * as NodeBuild from "#system/NodeBuild.ts";

import * as PanelAssets from "./PanelAssets.ts";

const askedOf = (dir: string, imageDigest: string) =>
  Effect.map(
    Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          PanelAssets.layer({ dir }).pipe(
            Layer.provide(NodeBuild.layer({ imageDigest })),
            Layer.provideMerge(BunHttpServer.layerHttpServices),
          ),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    ),
    ({ handler }) =>
      (etag = "", path = "/settings") =>
        Effect.promise(() =>
          handler(
            new Request(`http://node.test${path}`, {
              headers: { accept: "text/html", "if-none-match": etag },
            }),
          ),
        ),
  );

it.effect("serves a kept page again only while the same build serves it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(`${dir}/index.html`, "<head></head><body></body>");
    const before = yield* askedOf(dir, "sha256:old");
    const page = yield* before();
    const etag = page.headers.get("etag") ?? "";
    const kept = yield* before(etag);
    assert.strictEqual(kept.status, 304);

    const after = yield* askedOf(dir, "sha256:new");
    const updated = yield* after(etag);
    assert.strictEqual(updated.status, 200);
    const html = yield* Effect.promise(() => updated.text());
    assert.include(html, 'content="sha256:new"');
  }).pipe(Effect.scoped, Effect.provide(BunHttpServer.layerHttpServices)),
);

it.effect("names the build in the page under its file name too", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(`${dir}/index.html`, "<head></head><body></body>");
    const asked = yield* askedOf(dir, "sha256:new");
    for (const path of ["/index.html", "/index%2Ehtml", "//index.html"]) {
      const page = yield* asked("", path);
      const html = yield* Effect.promise(() => page.text());
      assert.include(html, 'content="sha256:new"', path);
    }
  }).pipe(Effect.scoped, Effect.provide(BunHttpServer.layerHttpServices)),
);
