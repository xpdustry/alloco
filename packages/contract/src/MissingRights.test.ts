import { assert, describe, it } from "vitest";

import * as MissingRights from "./MissingRights.ts";
import { MAX_ADDITIONS } from "./TokenExtension.ts";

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
      MissingRights.plain([...RIGHTS.slice(0, 1), ...RIGHTS.slice(0, 1)]),
      "Missing “Start, stop, restart and resolve alerts” and “Start, stop, restart and resolve alerts” on the server.",
    );
    assert.strictEqual(
      MissingRights.sentence(RIGHTS.slice(0, 1)),
      "Missing “Start, stop, restart and resolve alerts” on server unt_k7m4t9.",
    );
    assert.strictEqual(
      MissingRights.sentence(RIGHTS.slice(3)),
      "Missing membership in project prj_k7m4t9, “Manage node settings, alerts, updates and backups” on the node and a person signed in, not a token.",
    );
  });

  it("says who lifts a refusal no link does, to a token and to a person", () => {
    const [inside, , , , onNode, person] = RIGHTS;
    if (inside === undefined || onNode === undefined || person === undefined) {
      return assert.fail("no rights");
    }
    const { advice } = MissingRights;
    assert.strictEqual(advice([], "token"), "");
    assert.strictEqual(
      advice([inside], "token"),
      "No approval link can add these here. If the token's owner holds them, the owner can add them to the token on their Account page. If not, ask someone who holds “Invite, change and remove members” there to give them to the owner first.",
    );
    assert.strictEqual(
      advice([inside], "person"),
      "Ask someone who holds “Invite, change and remove members” there to give them to you.",
    );
    assert.strictEqual(
      advice([onNode], "person"),
      "Ask someone who holds “Give and change access to the node” on the node to give them to you.",
    );
    assert.strictEqual(
      advice([inside, onNode], "person"),
      "Ask someone who holds “Invite, change and remove members” there, and someone who holds “Give and change access to the node” on the node, to give them to you.",
    );
    assert.match(
      advice([inside, person], "token"),
      /^Ask the token's owner to sign in and do this\./u,
    );
    const many = Array.from({ length: MAX_ADDITIONS + 1 }, (_, index) => ({
      ...inside,
      scope: `unit:unt_${String(index).padStart(6, "0")}` as const,
    }));
    // The node sends no link for these whether or not the owner holds them: if not, editing the
    // token does nothing, and someone must give them to the owner first.
    assert.strictEqual(
      advice(many, "token"),
      "That is more than one approval link carries, whether or not the token's owner holds them. If possible, ask for fewer places or permissions in one call. If the owner holds them, they can also edit the token; if not, ask someone who holds “Invite, change and remove members” there to give them to the owner first.",
    );
    assert.notInclude(advice(many.slice(1), "token"), "more than one approval link");
    // A link carries each permission once on each place, however often it was asked.
    const again = Array.from({ length: MAX_ADDITIONS + 1 }, () => inside);
    assert.notInclude(advice(again, "token"), "more than one approval link");
    assert.notInclude(advice(many, "person"), "link", "a person has no token to add to");
  });
});
