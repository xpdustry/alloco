import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as System from "./System.ts";

const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(System.SystemUpdateRecord));

/** The record as 2026.12.6 answered it, before restarts existed. */
const BEFORE_RESTARTS = {
  updateId: "01m9x87270eq5snds6c9a9maek",
  stage: "done",
  targetVersion: "2026.12.6",
  failure: null,
  updatedAt: "2026-12-15T16:23:18.148Z",
};

describe("SystemUpdateRecord", () => {
  it.effect("reads an older node's record, which names no kind, as an update", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* decode(BEFORE_RESTARTS)).kind, "update");
    }),
  );

  it.effect("keeps the kind a newer node names", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* decode({ ...BEFORE_RESTARTS, kind: "restart" })).kind, "restart");
    }),
  );
});
