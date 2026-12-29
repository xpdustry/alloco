import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import * as Events from "./Events.ts";

const isCursor = Schema.is(Events.Cursor);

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
});
