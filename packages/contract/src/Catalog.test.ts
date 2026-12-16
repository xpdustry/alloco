import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { VariableEdit } from "./Catalog.ts";

describe("VariableEdit", () => {
  it("refuses a value with a NUL byte, which would keep the server from starting", () => {
    const edit = (value: string) => ({ op: "set", key: "A", kind: "value", value, revision: null });
    const decode = Schema.decodeUnknownOption(VariableEdit);
    assert.strictEqual(decode(edit("a\tb"))._tag, "Some");
    assert.strictEqual(decode(edit("a\0b"))._tag, "None");
  });
});
