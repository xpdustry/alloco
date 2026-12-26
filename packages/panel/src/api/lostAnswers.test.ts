import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";

import { failureNotice } from "../ui/notices.ts";
import { problemOf } from "../ui/problem.ts";
import * as LostAnswers from "./lostAnswers.ts";
import { ServerClient } from "./ServerApi.ts";
import { unitWith } from "./TestUnits.ts";

/** Answers a deploy with half a body, and drops everything else. */
const dropped = HttpClient.make((request) =>
  request.url.endsWith("/deploy")
    ? Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response('{"operationId":', { headers: { "content-type": "application/json" } }),
        ),
      )
    : Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request }),
        }),
      ),
).pipe(HttpClient.mapRequestInput(HttpClientRequest.prependUrl("http://node.test")));

layer(
  ServerClient.layer.pipe(
    Layer.provide(LostAnswers.layer),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, dropped)),
  ),
  { buildPerTest: true },
)("lost answers", (it) => {
  it.effect("says a change may have been made when its answer was lost", () =>
    Effect.gen(function* () {
      const { runtime, console } = yield* ServerClient;
      const params = { unitId: unitWith().id };
      const change = yield* Effect.flip(runtime.restartUnit({ params }));
      const { toast } = failureNotice("Could not restart paper", problemOf(change));
      assert.include(
        toast.description,
        "You asked to restart paper. The change may have been made.",
      );
      const cut = yield* Effect.flip(runtime.deployUnit({ params, payload: {} }));
      assert.isTrue(problemOf(cut).unconfirmed);
      const read = yield* Effect.flip(console.readConsoleOutput({ params, query: {} }));
      assert.strictEqual(problemOf(read).title, "Unable to reach the node.");
    }),
  );
});
