/**
 * Every request gets an id: in its `x-request-id` header, as the `instance` of any Problem it
 * answers with, on its `http.request` line, and on every line logged while it runs.
 */
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as TestStore from "#store/TestStore.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import { REQUEST_ID_HEADER } from "./HttpSecurity.ts";
import { harness, Problem } from "./TestHttp.ts";

const decodeNamedProblem = Schema.decodeUnknownEffect(
  Problem.pipe(Schema.fieldsAssign({ instance: Schema.String })),
);

layer(TestStore.platform, { buildPerTest: true })("request ids", (it) => {
  it.effect("names each request in its header, its Problem and its request line", () =>
    TestLifecycle.bare(
      Effect.gen(function* () {
        const { send, logged } = yield* harness;
        const refused = yield* send("/api/me");
        assert.strictEqual(refused.status, 401);
        const unknown = yield* send("/api/no-such-route");
        assert.strictEqual(unknown.status, 404);
        const healthy = yield* send("/api/live");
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
});
