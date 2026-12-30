import { assert, layer, onTestFinished, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";

import { changeEyes, layerFetch, showAs } from "./viewAs.ts";

const answering = Layer.succeed(FetchHttpClient.Fetch, () => Promise.resolve(new Response("{}")));

layer(Layer.provideMerge(layerFetch, answering), { buildPerTest: true })("viewAs", (it) => {
  it.effect("holds reads back until the last of two quick views is known", () =>
    Effect.gen(function* () {
      vi.stubGlobal("location", { href: "http://node.test/" });
      onTestFinished(() => void vi.unstubAllGlobals());
      yield* changeEyes(Effect.void);
      showAs(true);
      yield* TestClock.adjust("4 seconds");
      const ending = yield* Effect.forkChild(changeEyes(Effect.sleep("3 seconds")));
      yield* TestClock.adjust("1 millis");
      const http = yield* HttpClient.HttpClient;
      const read = yield* Effect.forkChild(http.get("http://node.test/api/units/unt_1"));
      yield* TestClock.adjust("2 seconds");
      assert.isUndefined(read.pollUnsafe());
      // The page says whether an update replaced it, also while nobody knows who it shows.
      yield* http.get("http://node.test/");
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(ending);
      showAs(false);
      yield* Fiber.join(read);
    }),
  );
});
