import type { Schemas } from "../api/client.ts";

type Membership = Schemas["Membership"];
type Invite = Schemas["Invite"];

export const byPlace = (
  a: Pick<Membership, "scope" | "person">,
  b: Pick<Membership, "scope" | "person">,
) =>
  Number(!a.scope.startsWith("org:")) - Number(!b.scope.startsWith("org:")) ||
  a.person.username.localeCompare(b.person.username);

export const holdersOf = (all: ReadonlyArray<Membership>, role: string | null) =>
  role === null ? all : all.filter((membership) => membership.roleId === role);

export const countOf = (list: Schemas["MembershipList"] | undefined, shown: number) => {
  if (list === undefined) return undefined;
  const all = list.memberships.length;
  return shown === all ? all : `${shown} of ${all}`;
};

export const byState = (
  a: Pick<Invite, "state" | "createdAt">,
  b: Pick<Invite, "state" | "createdAt">,
) =>
  Number(a.state !== "pending") - Number(b.state !== "pending") ||
  b.createdAt.localeCompare(a.createdAt);

export const codeOf = (made: Schemas["InviteCreated"] | Schemas["ApprovalPending"] | undefined) =>
  made !== undefined && "code" in made ? made.code : null;

export const inviteLinkOf = (origin: string, code: string) =>
  `${origin}/invite?code=${encodeURIComponent(code)}`;
