import { describe, expect, it } from "@effect/vitest";

import type { ActionTargets, ExactActionTargets, NoTargets } from "./ActionTargets.ts";

const acceptNoTargets = (targets: NoTargets) => targets;

describe("access/Targets", () => {
  it("enforces NoTargets and ExactActionTargets at compile time", () => {
    const empty: NoTargets = {};
    expect(acceptNoTargets(empty)).toEqual({});

    const nonEmpty = { unit: "id" };
    // @ts-expect-error -- NoTargets rejects non-empty object variables.
    acceptNoTargets(nonEmpty);
    // @ts-expect-error -- NoTargets rejects string primitives.
    acceptNoTargets("unit");
    // @ts-expect-error -- NoTargets rejects number primitives.
    acceptNoTargets(42);
    // @ts-expect-error -- NoTargets rejects boolean primitives.
    acceptNoTargets(true);

    // @ts-expect-error -- ExactActionTargets rejects maps missing an Access.Action key.
    type _MissingAction = ExactActionTargets<Omit<ActionTargets, "org.create">>;
    type WithExtra = ActionTargets & { readonly "retired.action": NoTargets };
    // @ts-expect-error -- ExactActionTargets rejects maps with an extra retired action key.
    type _ExtraAction = ExactActionTargets<WithExtra>;
    type _Valid = ExactActionTargets<ActionTargets>;
    const validKey: keyof _Valid = "org.create";
    expect(validKey).toBe("org.create");
  });
});
