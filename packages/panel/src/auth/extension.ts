import type { TokenExtension } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { atLeast } from "../navigation/me.ts";
import type { Level } from "../org/grid.ts";
import { isLevelGrant, type LevelGrant, type TokenGrant } from "./grants.ts";

type Addition = TokenExtension.Addition;

/**
 * What one asked level does to the token: `new` where it holds nothing of that category there,
 * `raised` over a lower level it holds, `held` where it already holds as much or more. What it
 * holds counts every grant on that place or one holding it, roles included; `from` is
 * `"unknown"` under a role this person cannot read.
 */
export interface Change {
  readonly addition: Addition;
  readonly state: "new" | "raised" | "held";
  readonly from: LevelGrant["level"] | "unknown" | null;
}

/** What a role gives on a scope; `undefined` for one this person cannot list. */
type LevelsOfRole = (scope: string, role: string) => Schemas["Levels"] | undefined;

/** `scope` and the places that hold it. */
type CoveringOf = (scope: string) => ReadonlyArray<string>;

export interface Plan {
  readonly changes: ReadonlyArray<Change>;
  /** The token's grants once confirmed: the ones it has, with each new or raised level in place. */
  readonly grants: ReadonlyArray<TokenGrant>;
  readonly adds: boolean;
}

const sameSlot = (grant: TokenGrant, addition: Addition) =>
  isLevelGrant(grant) && grant.scope === addition.scope && grant.category === addition.category;

const higher = (a: Level, b: Level): Level => (atLeast(a, b) ? a : b);

const changeOf = (
  grants: ReadonlyArray<TokenGrant>,
  addition: Addition,
  levelsOfRole: LevelsOfRole,
  coveringOf: CoveringOf,
): Change => {
  const covering = coveringOf(addition.scope);
  let held: Level = "none";
  let unread = false;
  for (const grant of grants.filter((each) => covering.includes(each.scope))) {
    if (isLevelGrant(grant)) {
      if (grant.category === addition.category) held = higher(held, grant.level);
      continue;
    }
    const levels = levelsOfRole(grant.scope, grant.roleId);
    if (levels === undefined) unread = true;
    else held = higher(held, levels[addition.category]);
  }
  const from = held === "none" ? null : held;
  if (atLeast(held, addition.level)) return { addition, state: "held", from };
  if (unread) return { addition, state: "raised", from: "unknown" };
  return { addition, state: from === null ? "new" : "raised", from };
};

/** Lays an extension link's additions over a token's grants; an addition replaces a lower level of its slot. */
export const planExtension = (
  grants: ReadonlyArray<TokenGrant>,
  additions: ReadonlyArray<Addition>,
  levelsOfRole: LevelsOfRole,
  coveringOf: CoveringOf = (scope) => [scope],
): Plan => {
  const changes = additions.map((addition) => changeOf(grants, addition, levelsOfRole, coveringOf));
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
