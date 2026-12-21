import type { ReactNode } from "react";

import type { Capability } from "../api/capabilities.ts";
import { Icon } from "../ui/Icons.tsx";

/** What a row the person may not give says: where they lack it is said once, beside the outline. */
const NOT_YOURS = "Not yours to give";

/** What a row's check says on it: short when denied, the places left to `refusedIn`. */
export const rowReason = (gate: Capability | undefined): string | null => {
  if (gate === undefined || gate.allowed) return null;
  return gate.state === "denied" ? NOT_YOURS : gate.reason;
};

/** Where a refusal says the person lacks a permission; empty when it names none. */
const lackedIn = (gate: Extract<Capability, { readonly state: "denied" }>) =>
  (gate.missing ?? []).flatMap((right) => (right.kind === "permission" ? [right.scope] : []));

/**
 * What the denied `gates` say between them, each once: the places they name as lacking a
 * permission, and the refusals that name none, such as a missing membership, as the node put them.
 */
export const refusedIn = (gates: ReadonlyArray<Capability>) => {
  const denials = gates.flatMap((gate) => (gate.state === "denied" ? [gate] : []));
  const places = new Set(denials.flatMap(lackedIn));
  const others = new Set(
    denials.filter((gate) => lackedIn(gate).length === 0).map((gate) => gate.reason),
  );
  return { places: [...places], others: [...others] };
};

/**
 * Why rows are marked, said once: `lead`, then where the person lacks them, each place as `name`
 * says it, by name rather than by ID.
 */
export function LockedBecause({
  lead,
  places,
  others,
  name,
}: {
  readonly lead: string;
  readonly places: ReadonlyArray<string>;
  readonly others: ReadonlyArray<string>;
  /** A place as a phrase: `on games`, `in this organisation`. */
  readonly name: (scope: string) => ReactNode;
}) {
  if (places.length === 0 && others.length === 0) return null;
  return (
    <div className="flex items-start gap-1.5 text-xs text-muted-foreground">
      <Icon name="lock" className="mt-0.5 size-3.5 shrink-0" />
      <div className="flex min-w-0 flex-col gap-1">
        {places.length === 0 ? null : (
          <p>
            {lead} You lack what is marked “{NOT_YOURS}”{" "}
            {places.map((scope, index) => (
              <span key={scope}>
                {index === 0 ? null : index === places.length - 1 ? " and " : ", "}
                {name(scope)}
              </span>
            ))}
            .
          </p>
        )}
        {others.map((each) => (
          <p key={each}>{each}</p>
        ))}
      </div>
    </div>
  );
}
