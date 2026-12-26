import { assert, describe, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import * as Catalog from "./Catalog.ts";
import * as Gateway from "./Gateway.ts";

const refusal = <A>(schema: Schema.Codec<A, unknown>, input: unknown) => {
  const decoded = Schema.decodeUnknownExit(schema)(input);
  return Exit.isFailure(decoded) ? String(decoded.cause) : "decoded";
};

describe("contract/Scalars", () => {
  it("names the choices a named schema refused, not its name", () => {
    const protocol = refusal(Catalog.PortCreate, { containerPort: 80, protocol: "http" });
    assert.include(protocol, 'Expected "tcp" or "udp"');
    assert.notInclude(protocol, "Protocol");
    assert.include(refusal(Gateway.RedirectStatus, 303), "Expected 301, 302, 307 or 308");
  });

  it("names the key that tells a union's objects apart, and its choices", () => {
    const edits = refusal(Catalog.VariableEdits, { edits: [{ key: "A", value: "x" }] });
    assert.include(edits, `Expected an object whose "op" is "keep", "set", "generate" or "remove"`);
  });

  it("still says what is wrong inside the object a union picked", () => {
    const edits = refusal(Catalog.VariableEdits, { edits: [{ op: "set", key: "A", value: "x" }] });
    assert.include(edits, "Missing key");
    assert.include(edits, `["kind"]`);
  });
});
