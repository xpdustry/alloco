import type { Access, Runtime } from "@alloco/contract";
import type { Query } from "effect/ui";

import type { CheckAccess } from "../api/sharedQueries.ts";
import { type Gate, gatesOf } from "../operations/accessChecks.ts";

export interface NamedCheck {
  readonly name: string;
  readonly check: Access.Check;
}

/** A backup stops or pauses the servers that write to the volume, so it needs their restart right. */
export const backUpChecks = ({ id, mounters }: Runtime.Volume): ReadonlyArray<NamedCheck> => [
  { name: `back-up:${id}`, check: { action: "backup.create", targets: { volume: id } } },
  ...[...new Set(mounters.filter(({ readOnly }) => !readOnly).map(({ unitId }) => unitId))].map(
    (unit): NamedCheck => ({
      name: `back-up:${id}`,
      check: { action: "power.restart", targets: { unit } },
    }),
  ),
];

/** Checks that share a name must all pass. */
export const namedGates = (
  checks: ReadonlyArray<NamedCheck>,
  read: Query.Result<typeof CheckAccess>,
) => {
  const gate = gatesOf(read);
  return (name: string): Gate => {
    const gates = checks.flatMap((each, index) => (each.name === name ? [gate(index)] : []));
    return (
      gates.find(({ allowed }) => !allowed) ??
      gates[0] ?? { allowed: false, reason: "Permission denied." }
    );
  };
};
