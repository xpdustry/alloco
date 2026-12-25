import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { retainedQueryValue } from "./retainedQueryValue.ts";

describe("retainedQueryValue", () => {
  it("does not resurrect a refused snapshot on a later transient failure", () => {
    const unit = { id: "unt_1", name: "survival" };
    const loaded = AsyncResult.success(unit);
    assert.strictEqual(retainedQueryValue(loaded), unit);

    const forbidden = AsyncResult.fail(Cause.fail({ status: 403, title: "Permission denied" }), {
      previousSuccess: Option.some(loaded),
    });
    assert.isNull(retainedQueryValue(forbidden));

    const unavailable = AsyncResult.fail(
      Cause.fail({ status: 503, title: "Service unavailable" }),
      { previousSuccess: Option.some(loaded) },
    );
    assert.isNull(retainedQueryValue(unavailable));

    const fresh = AsyncResult.success({ id: "unt_1", name: "survival" });
    assert.deepStrictEqual(retainedQueryValue(fresh), { id: "unt_1", name: "survival" });
  });
});
