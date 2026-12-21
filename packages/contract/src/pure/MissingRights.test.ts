import { assert, describe, it } from "vitest";

import * as MissingRights from "./MissingRights.ts";

const RIGHTS: ReadonlyArray<MissingRights.MissingRight> = [
  { kind: "permission", permission: "power.control", scope: "unit:unt_k7m4t9" },
  { kind: "permission", permission: "volumes.manage", scope: "unit:unt_k7m4t9" },
  { kind: "permission", permission: "org.manage", scope: "org:org_0k7m4t" },
  { kind: "membership", scope: "project:prj_k7m4t9" },
  { kind: "permission", permission: "node.settings", scope: "node" },
  { kind: "person" },
];

describe("MissingRights", () => {
  it("names each right the same way for every client, places by kind and ID", () => {
    assert.deepStrictEqual(RIGHTS.map(MissingRights.describe), [
      "“Start, stop, restart and resolve alerts” on server unt_k7m4t9",
      "“Resize and mount its volumes” on server unt_k7m4t9",
      "“Manage organisation settings, integrations and backup policies” on organisation org_0k7m4t",
      "membership in project prj_k7m4t9",
      "“Manage node settings, alerts, updates and backups” on the node",
      "a person signed in, not a token",
    ]);
  });

  it("spells a permission with the ID a terminal's flags take, and the rest as described", () => {
    assert.deepStrictEqual(RIGHTS.slice(2, 4).map(MissingRights.spell), [
      "“Manage organisation settings, integrations and backup policies” (org.manage) on organisation org_0k7m4t",
      "membership in project prj_k7m4t9",
    ]);
  });

  it("says all of them in one sentence, and nothing for none", () => {
    assert.strictEqual(MissingRights.sentence([]), "");
    assert.strictEqual(
      MissingRights.sentence(RIGHTS.slice(0, 1)),
      "Missing “Start, stop, restart and resolve alerts” on server unt_k7m4t9.",
    );
    assert.strictEqual(
      MissingRights.sentence(RIGHTS.slice(3)),
      "Missing membership in project prj_k7m4t9, “Manage node settings, alerts, updates and backups” on the node and a person signed in, not a token.",
    );
  });
});
