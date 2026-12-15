import type { Schemas } from "../api/client.ts";
import { inviteCoversScope } from "./invites.ts";

type Membership = Schemas["Membership"];
type Invite = Schemas["Invite"];

export const holdersOf = (all: ReadonlyArray<Membership>, role: string | null) =>
  role === null ? all : all.filter((membership) => membership.roleId === role);

const byState = (a: Pick<Invite, "state" | "createdAt">, b: Pick<Invite, "state" | "createdAt">) =>
  Number(a.state !== "pending") - Number(b.state !== "pending") ||
  b.createdAt.localeCompare(a.createdAt);

export const inviteLinkOf = (origin: string, code: string) =>
  `${origin}/invite?code=${encodeURIComponent(code)}`;

export interface Holder {
  readonly person: Membership["person"];
  readonly grants: [Membership, ...Membership[]];
}

// Project lists also include grants on individual servers. Show the closest match first.
const distance = (grant: Membership, scope: string) => {
  if (grant.scope === scope) return 0;
  if (grant.scope.startsWith("unit:")) return 3;
  return grant.scope.startsWith("org:") ? 2 : 1;
};

export const peopleWithAccess = (memberships: ReadonlyArray<Membership>, scope: string) => {
  const people = new Map<string, Holder>();
  for (const grant of memberships) {
    const existing = people.get(grant.person.id);
    if (existing) existing.grants.push(grant);
    else people.set(grant.person.id, { person: grant.person, grants: [grant] });
  }
  const holders = [...people.values()];
  const rank = (a: Membership, b: Membership) =>
    distance(a, scope) - distance(b, scope) || a.scope.localeCompare(b.scope);
  for (const holder of holders) holder.grants.sort(rank);
  return holders.sort(
    (a, b) =>
      distance(a.grants[0], scope) - distance(b.grants[0], scope) ||
      a.person.username.localeCompare(b.person.username),
  );
};

export const visibleInvites = <T extends Invite>(
  invites: ReadonlyArray<T>,
  scope: string | undefined,
  now: number,
): ReadonlyArray<T> =>
  invites
    .map((invite) =>
      invite.state === "pending" && Date.parse(invite.expiresAt) <= now
        ? { ...invite, state: "expired" as const }
        : invite,
    )
    .filter(
      (invite) =>
        scope === undefined || (invite.state === "pending" && inviteCoversScope(invite, scope)),
    )
    .sort(byState);
