import type { TokenExtension } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { atLeast } from "../navigation/me.ts";
import type { Level } from "../org/grid.ts";
import { isLevelGrant, type LevelGrant, type TokenGrant } from "./grants.ts";

type Addition = TokenExtension.Addition;

/**
 * What one asked level does to the token: `new` where it holds nothing of that category there,
 * `raised` over a lower level it holds, `held` where it already holds as much or more. What it
 * holds counts its role there too; `from` is `"unknown"` under a role this person cannot read.
 */
export interface Change {
  readonly addition: Addition;
  readonly state: "new" | "raised" | "held";
  readonly from: LevelGrant["level"] | "unknown" | null;
}

/** What a role gives on a scope; `undefined` for one this person cannot list. */
type LevelsOfRole = (scope: string, role: string) => Schemas["Levels"] | undefined;

export interface Plan {
  readonly changes: ReadonlyArray<Change>;
  /** The token's grants once confirmed: the ones it has, with each new or raised level in place. */
  readonly grants: ReadonlyArray<TokenGrant>;
  readonly adds: boolean;
}

const sameSlot = (grant: TokenGrant, addition: Addition) =>
  isLevelGrant(grant) && grant.scope === addition.scope && grant.category === addition.category;

/** What the role on the addition's scope gives of its category: `undefined` when it cannot be read. */
const roleLevelOf = (
  grants: ReadonlyArray<TokenGrant>,
  addition: Addition,
  levelsOfRole: LevelsOfRole,
): Level | undefined => {
  const role = grants.find((grant) => !isLevelGrant(grant) && grant.scope === addition.scope);
  if (role === undefined || isLevelGrant(role)) return "none";
  // An addition of the Node category is on the node scope: the link parser refuses it elsewhere.
  return levelsOfRole(role.scope, role.roleId)?.[addition.category];
};

const changeOf = (
  grants: ReadonlyArray<TokenGrant>,
  addition: Addition,
  levelsOfRole: LevelsOfRole,
): Change => {
  const slot = grants.find((grant) => sameSlot(grant, addition));
  const level: Level = slot !== undefined && isLevelGrant(slot) ? slot.level : "none";
  const role = roleLevelOf(grants, addition, levelsOfRole);
  const held = atLeast(level, role ?? "none") ? level : (role ?? "none");
  const from = held === "none" ? null : held;
  if (atLeast(held, addition.level)) return { addition, state: "held", from };
  if (role === undefined) return { addition, state: "raised", from: "unknown" };
  return { addition, state: from === null ? "new" : "raised", from };
};

/** Lays an extension link's additions over a token's grants; an addition replaces a lower level of its slot. */
export const planExtension = (
  grants: ReadonlyArray<TokenGrant>,
  additions: ReadonlyArray<Addition>,
  levelsOfRole: LevelsOfRole,
): Plan => {
  const changes = additions.map((addition) => changeOf(grants, addition, levelsOfRole));
  const taken = changes.filter((change) => change.state !== "held").map((each) => each.addition);
  return {
    changes,
    grants: [
      ...grants.filter((grant) => !taken.some((addition) => sameSlot(grant, addition))),
      ...taken.map(({ scope, category, level }) => ({ scope, category, level })),
    ],
    adds: taken.length > 0,
  };
};
