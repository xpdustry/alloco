import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { SelectField, SelectFieldEvents, SelectFieldMessage } from "./SelectField.ts";

describe("SelectField", () => {
  it.effect("says only that another value was picked", () =>
    Effect.gen(function* () {
      const options = ["one", "two"].map((value) => ({ value, label: value }));
      const story = yield* Story.make(SelectField, { label: "Count", options, value: "one" });
      story
        .send(SelectFieldMessage.RequestedOpen({ open: true }))
        .send(SelectFieldMessage.Picked({ value: "one" }))
        .check(({ model, emitted }) => assert.deepStrictEqual([model.open, emitted], [false, []]))
        .send(SelectFieldMessage.Picked({ value: "two" }))
        .emitted(SelectFieldEvents.Picked({ value: "two" }));
    }),
  );
});
