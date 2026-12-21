import type { Schemas } from "../api/client.ts";
import { inviteCoversScope } from "./invites.ts";

type Invite = Schemas["Invite"];

const byState = (a: Pick<Invite, "state" | "createdAt">, b: Pick<Invite, "state" | "createdAt">) =>
  Number(a.state !== "pending") - Number(b.state !== "pending") ||
  b.createdAt.localeCompare(a.createdAt);

export const inviteLinkOf = (origin: string, code: string) =>
  `${origin}/invite?code=${encodeURIComponent(code)}`;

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
