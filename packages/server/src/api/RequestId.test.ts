/**
 * Every request gets an id: in its `x-request-id` header, as the `instance` of any Problem it
 * answers with, on its `http.request` line, and on every line logged while it runs.
 */
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as EffectLogger from "effect/Logger";
import * as References from "effect/References";
import * as Schema from "effect/Schema";

import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";
import * as TestSystem from "#system/TestSystem.ts";

import { REQUEST_ID_HEADER } from "./Security.ts";
import { harness, harnessOf, Problem, routes } from "./TestHttp.ts";

const decodeNamedProblem = Schema.decodeUnknownEffect(
  Problem.pipe(Schema.fieldsAssign({ instance: Schema.String })),
);

/** A route that logs while it runs, beside every real one. */
const probe = HttpRouter.add(
  "GET",
  "/v1/probe",
  Effect.as(Effect.logInfo("inside the request"), HttpServerResponse.empty({ status: 204 })),
);

layer(TestStore.platform, { buildPerTest: true })("request ids", (it) => {
  it.effect("names each request in its header, its Problem and its request line", () =>
    TestLifecycle.bare(
      Effect.gen(function* () {
        const { send, logged } = yield* harness;
        const refused = yield* send("/v1/me");
        assert.strictEqual(refused.status, 401);
        const unknown = yield* send("/v1/no-such-route");
        assert.strictEqual(unknown.status, 404);
        const healthy = yield* send("/v1/healthz");
        assert.strictEqual(healthy.status, 200);

        const ids = Arr.map([refused, unknown, healthy], (sent) => sent.headers[REQUEST_ID_HEADER]);
        assert.lengthOf(new Set(ids), 3, ids.join(", "));
        // Both the API's own Problems and the router's refusals name their request.
        const instances = yield* Effect.forEach(
          [refused, unknown],
          (sent) => Effect.map(decodeNamedProblem(sent.json), (problem) => problem.instance),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(instances, [
          `urn:alloco:request:${ids[0] ?? ""}`,
          `urn:alloco:request:${ids[1] ?? ""}`,
        ]);
        const lines = yield* logged;
        const requestLines = Arr.filter(lines, (line) => line.includes('"event":"http.request"'));
        for (const id of ids) {
          assert.isTrue(
            requestLines.some((line) => line.includes(`"requestId":"${id ?? ""}"`)),
            lines.join("\n"),
          );
        }
      }),
    ),
  );

  it.effect("annotates every line a request logs with its id", () =>
    TestLifecycle.bare(
      Effect.gen(function* () {
        const annotated: Array<unknown> = [];
        const capture = EffectLogger.make((options) => {
          annotated.push(options.fiber.getRef(References.CurrentLogAnnotations)["requestId"]);
        });
        const { send } = yield* harnessOf(Layer.mergeAll(routes, probe), TestSystem.layer());
        const sent = yield* send("/v1/probe").pipe(Effect.provide(EffectLogger.layer([capture])));
        assert.strictEqual(sent.status, 204);
        assert.include(annotated, sent.headers[REQUEST_ID_HEADER]);
      }),
    ),
  );
});
