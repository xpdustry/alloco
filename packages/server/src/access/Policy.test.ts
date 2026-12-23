import { Ids } from "@alloco/contract";
import { TokenExtension } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import { assert, describe, it } from "vitest";

import type * as PermissionRules from "./PermissionRules.ts";
import * as Policy from "./Policy.ts";

const TOKEN = Ids.TokenId.make("tok_01m83gn9e8ef7bz15dxksj99sv");
const PERSON = Ids.PersonId.make("per_01m83gn9e8ef7bz15dxksj99sv");
const actor = { kind: "token", tokenId: TOKEN, personId: PERSON } as const;

const REASON = "The token lacks the rights for this. Its owner can add them.";

/** A token refused `count` permissions its owner holds, each on a server of its own. */
const refusedOn = (count: number): PermissionRules.Decision => {
  const extend = Arr.makeBy(count, (index) => ({
    permission: "power.control" as const,
    scope: `unit:unt_${String(index).padStart(26, "0")}` as const,
  }));
  return {
    status: "deny",
    reason: REASON,
    missing: Arr.map(extend, (each) => ({ kind: "permission" as const, ...each })),
    cause: "rights",
    extend,
  };
};

describe("access/Policy", () => {
  it("says the owner can add what a token lacks only beside a link, or that it is too much for one", () => {
    const fits = Policy.capability(actor, refusedOn(TokenExtension.MAX_ADDITIONS));
    assert.isNotNull(fits.extendUrl);
    assert.strictEqual(fits.reason, REASON);

    const tooMany = Policy.capability(actor, refusedOn(TokenExtension.MAX_ADDITIONS + 1));
    assert.isNull(tooMany.extendUrl);
    assert.strictEqual(
      tooMany.reason,
      `${REASON} They are more than one approval link carries: if possible, ask for fewer places at once, or the owner can edit the token.`,
    );
  });
});
