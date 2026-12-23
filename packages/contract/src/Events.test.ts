import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import * as Events from "./Events.ts";
import * as Ids from "./Ids.ts";

const Json = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeEffect(Json);
const encodeJson = Schema.encodeEffect(Json);
const decodeEvent = Schema.decodeUnknownEffect(Events.Event);
const encodeEvent = Schema.encodeEffect(Events.Event);
const isCursor = Schema.is(Events.Cursor);
const isScope = Schema.is(Events.EventScope);
const isCommitted = Schema.is(Events.CommittedEvent);

/** Decodes a wire envelope and encodes it back, as the server and a client would between them. */
const roundTrip = (wire: unknown) => Effect.flatMap(decodeEvent(wire), encodeEvent);

describe("Events", () => {
  it("formats and parses cursors", () => {
    const cursor = Events.formatCursor("01h455vb4pex5vsknk084sn02q", 42);
    assert.strictEqual(cursor, "01h455vb4pex5vsknk084sn02q:42");
    assert.isTrue(isCursor(cursor));
    assert.deepStrictEqual(Events.parseCursor(cursor), {
      bootEpoch: "01h455vb4pex5vsknk084sn02q",
      eventSeq: 42,
    });
    assert.deepStrictEqual(Events.parseCursor("epoch:0"), { bootEpoch: "epoch", eventSeq: 0 });
    for (const malformed of ["", "epoch", "epoch:", ":1", "epoch:01", "epoch:-1", "a:b:1"]) {
      assert.isUndefined(Events.parseCursor(malformed), malformed);
      assert.isFalse(isCursor(malformed), malformed);
    }
  });

  it("prefers a nonempty Last-Event-ID over ?after=", () => {
    assert.strictEqual(Events.resolveCursor({ lastEventId: "e:5", after: "e:1" }), "e:5");
    assert.strictEqual(Events.resolveCursor({ lastEventId: "", after: "e:1" }), "e:1");
    assert.strictEqual(Events.resolveCursor({ after: "e:1" }), "e:1");
    assert.strictEqual(Events.resolveCursor({ lastEventId: "e:5" }), "e:5");
    assert.isUndefined(Events.resolveCursor({ lastEventId: "", after: "" }));
    assert.isUndefined(Events.resolveCursor({}));
  });

  it.effect("scopes events to the node or to one resource", () =>
    Effect.gen(function* () {
      const org = yield* Ids.make("org");
      const project = yield* Ids.make("prj");
      const unit = yield* Ids.make("unt");
      const person = yield* Ids.make("per");
      for (const scope of ["node", `org:${org}`, `project:${project}`, `unit:${unit}`]) {
        assert.isTrue(isScope(scope), scope);
      }
      assert.isTrue(isScope(`person:${person}`));
      for (const scope of [`org:${project}`, "me", "org:", `${org}`]) {
        assert.isFalse(isScope(scope), scope);
      }
    }),
  );

  it.effect("carries the path of a committed event's scope, and reads one without it", () =>
    Effect.gen(function* () {
      const org = yield* Ids.make("org");
      const project = yield* Ids.make("prj");
      const unit = yield* Ids.make("unt");
      const event = (path?: unknown): unknown => ({
        id: "01h455vb4pex5vsknk084sn02q:7",
        type: "unit.state",
        at: "2026-11-19T21:13:05.000Z",
        scope: `unit:${unit}`,
        ...(path === undefined ? {} : { path }),
        resourceId: unit,
        revision: null,
        data: { state: "running", cause: null },
      });
      const stamped = event({ orgId: org, projectId: project, unitId: unit });
      const stampedAgain = yield* roundTrip(stamped);
      // From a node older than paths.
      const olderAgain = yield* roundTrip(event());
      const swapped = yield* Effect.exit(
        decodeEvent(event({ orgId: project, projectId: org, unitId: unit })),
      );
      assert.deepStrictEqual(stampedAgain, stamped);
      assert.deepStrictEqual(olderAgain, event());
      assert.isTrue(Exit.isFailure(swapped));
    }),
  );

  it.effect("round-trips the documented envelopes, discriminated by type", () =>
    Effect.gen(function* () {
      const unit = yield* Ids.make("unt");
      const run = yield* Ids.make("run");
      const project = yield* Ids.make("prj");
      const state: unknown = {
        id: "01h455vb4pex5vsknk084sn02q:7",
        type: "unit.state",
        at: "2026-11-19T21:13:05.000Z",
        scope: `project:${project}`,
        resourceId: unit,
        revision: 42,
        data: {
          state: "running",
          cause: null,
        },
      };
      const metrics: unknown = {
        type: "unit.metrics",
        scope: `unit:${unit}`,
        resourceId: unit,
        data: {
          runId: run,
          sampledAt: "2026-11-19T21:13:05.000Z",
          intervalMs: 2000,
          cpuCores: 0.42,
          memoryBytes: 734_003_200,
          rxBytesTotal: 1200,
          txBytesTotal: 800,
          readBytesTotal: 0,
          writtenBytesTotal: 4096,
        },
      };
      const reset: unknown = { type: "reset", data: { reason: "evicted", buildId: "0.0.0" } };
      const changed: unknown = {
        id: "01h455vb4pex5vsknk084sn02q:8",
        type: "resource.changed",
        at: "2026-11-19T21:13:06.000Z",
        scope: "node",
        resourceId: null,
        revision: null,
        data: { kind: "node_health" },
      };

      const stateAgain = yield* roundTrip(state);
      const metricsAgain = yield* roundTrip(metrics);
      const resetAgain = yield* roundTrip(reset);
      const changedAgain = yield* roundTrip(changed);
      assert.deepStrictEqual(stateAgain, state);
      assert.deepStrictEqual(metricsAgain, metrics);
      assert.deepStrictEqual(resetAgain, reset);
      assert.deepStrictEqual(changedAgain, changed);

      const decoded = yield* decodeEvent(state);
      const decodedReset = yield* decodeEvent(reset);
      assert.isTrue(decoded.type === "unit.state" && decoded.data.state === "running");
      assert.isTrue(isCommitted(decoded));
      assert.isFalse(isCommitted(decodedReset), "stream-only events carry no cursor");

      const text = yield* encodeJson(state);
      const unknownType = yield* decodeJson(Str.replace("unit.state", "unit.gone")(text));
      const noCursor = yield* decodeJson(Str.replace(":7", "")(text));
      const refusedType = yield* Effect.exit(decodeEvent(unknownType));
      const refusedCursor = yield* Effect.exit(decodeEvent(noCursor));
      assert.strictEqual(refusedType._tag, "Failure");
      assert.strictEqual(refusedCursor._tag, "Failure");
    }),
  );
});
