import type { TokenExtension } from "@alloco/contract/pure";

import { atLeast } from "../navigation/me.ts";
import { isLevelGrant, type LevelGrant, type TokenGrant } from "./grants.ts";

type Addition = TokenExtension.Addition;

/**
 * What one asked level does to the token: `new` where it holds nothing of that category there,
 * `raised` over a lower level it holds, `held` where it already holds as much or more.
 */
export interface Change {
  readonly addition: Addition;
  readonly state: "new" | "raised" | "held";
  readonly from: LevelGrant["level"] | null;
}

export interface Plan {
  readonly changes: ReadonlyArray<Change>;
  /** The token's grants once confirmed: the ones it has, with each new or raised level in place. */
  readonly grants: ReadonlyArray<TokenGrant>;
  readonly adds: boolean;
}

const sameSlot = (grant: TokenGrant, addition: Addition) =>
  isLevelGrant(grant) && grant.scope === addition.scope && grant.category === addition.category;

const changeOf = (grants: ReadonlyArray<TokenGrant>, addition: Addition): Change => {
  const held = grants.find((grant) => sameSlot(grant, addition));
  if (held === undefined || !isLevelGrant(held)) return { addition, state: "new", from: null };
  return {
    addition,
    state: atLeast(held.level, addition.level) ? "held" : "raised",
    from: held.level,
  };
};

/** Lays an extension link's additions over a token's grants; an addition replaces a lower level of its slot. */
export const planExtension = (
  grants: ReadonlyArray<TokenGrant>,
  additions: ReadonlyArray<Addition>,
): Plan => {
  const changes = additions.map((addition) => changeOf(grants, addition));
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

/** Changes grouped by the place they are asked on, in the order the link names them. */
export const byPlace = (
  changes: ReadonlyArray<Change>,
): ReadonlyMap<string, ReadonlyArray<Change>> => {
  const places = new Map<string, Array<Change>>();
  for (const change of changes) {
    const scope = change.addition.scope;
    places.set(scope, [...(places.get(scope) ?? []), change]);
  }
  return places;
};
