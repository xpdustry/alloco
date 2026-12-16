import { assert, describe, it } from "vitest";

import * as MissingRights from "./MissingRights.ts";

const RIGHTS: ReadonlyArray<MissingRights.MissingRight> = [
  { kind: "level", category: "power", level: "write", scope: "unit:unt_k7m4t9" },
  { kind: "level", category: "config", level: "full", scope: "org:org_0k7m4t" },
  { kind: "membership", scope: "project:prj_k7m4t9" },
  { kind: "level", category: "node", level: "full", scope: "node" },
  { kind: "person" },
];

describe("MissingRights", () => {
  it("names each right the same way for every client, places by kind and ID", () => {
    assert.deepStrictEqual(RIGHTS.map(MissingRights.describe), [
      "Power write on server unt_k7m4t9",
      "Config full on organisation org_0k7m4t",
      "membership in project prj_k7m4t9",
      "Node full on the node",
      "a person signed in, not a token",
    ]);
  });

  it("says all of them in one sentence, and nothing for none", () => {
    assert.strictEqual(MissingRights.sentence([]), "");
    assert.strictEqual(
      MissingRights.sentence(RIGHTS.slice(0, 1)),
      "Missing Power write on server unt_k7m4t9.",
    );
    assert.strictEqual(
      MissingRights.sentence(RIGHTS.slice(2)),
      "Missing membership in project prj_k7m4t9, Node full on the node and a person signed in, not a token.",
    );
  });
});
