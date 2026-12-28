import type { Html } from "effect/ui/html";

import type { Gate } from "../api/accessGates.ts";
import { Icon } from "../ui/Icons.ts";

const NOT_YOURS = "Not yours to give";

export const rowReason = (gate: Gate | undefined): string | null => {
  if (gate === undefined || gate.allowed) return null;
  return gate.state === "denied" ? NOT_YOURS : gate.reason;
};

const lackedIn = ({ missing }: Gate) =>
  missing.flatMap((right) => (right.kind === "permission" ? [right.scope] : []));

export const listed = (names: ReadonlyArray<string>) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;

export const LockedBecause = <M>(
  h: Html.H<M>,
  options: {
    readonly lead: string;
    readonly gates: ReadonlyArray<Gate>;
    readonly name: (scope: string) => string;
  },
) => {
  const denials = options.gates.filter(({ state }) => state === "denied");
  const places = [...new Set(denials.flatMap(lackedIn))];
  const others = new Set(
    denials.filter((gate) => lackedIn(gate).length === 0).map(({ reason }) => reason),
  );
  if (places.length === 0 && others.size === 0) return null;
  return h.div
    .class("flex items-start gap-2 text-xs text-pretty text-muted-foreground")
    .attr("role", "note")
    .children(
      Icon(h, "shield", "mt-0.5 size-3.5"),
      h.div.class("flex flex-col gap-1").children(
        places.length === 0
          ? null
          : h.p.children(
              `${options.lead} You lack what is marked “${NOT_YOURS}” ${listed(places.map(options.name))}.`,
            ),
        [...others].map((each) => h.p.key(each ?? "").children(each)),
      ),
    );
};
