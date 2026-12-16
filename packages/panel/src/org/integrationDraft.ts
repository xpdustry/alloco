import { DiscordIds } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import type { Based, SeenRevision } from "../api/seen.ts";

type Integration = Schemas["Integration"];
export type Kind = Schemas["IntegrationKind"];

export const MAX_NAME = 64;
export const MAX_ADDRESS = 253;
export const MAX_ACCESS_KEY_ID = 128;
export const MAX_USERNAME = 256;
export const MAX_SECRET = 1024;

export interface Draft {
  readonly kind: Kind;
  readonly name: string;
  readonly address: string;
  readonly accessKeyId: string;
  readonly username: string;
  readonly secret: string;
  /** What a Discord webhook sends besides problems. */
  readonly startsAndStops: boolean;
  readonly deploys: boolean;
  /** The Discord IDs its problems ping, as typed: separated by spaces or commas. */
  readonly pingUsers: string;
  readonly pingRoles: string;
}

export const blankDraft = (kind: Kind): Draft => ({
  kind,
  name: "",
  address: "",
  accessKeyId: "",
  username: "",
  secret: "",
  startsAndStops: false,
  deploys: false,
  pingUsers: "",
  pingRoles: "",
});

export const draftOf = (integration: Integration): Draft => ({
  kind: integration.kind,
  name: integration.name,
  address: integration.address,
  accessKeyId: integration.accessKeyId ?? "",
  username: integration.username ?? "",
  secret: "",
  startsAndStops: integration.discord?.startsAndStops ?? false,
  deploys: integration.discord?.deploys ?? false,
  pingUsers: integration.discord?.pingUsers.join(", ") ?? "",
  pingRoles: integration.discord?.pingRoles.join(", ") ?? "",
});

const idsIn = (typed: string) => [...new Set(typed.split(/[\s,]+/u).filter((id) => id !== ""))];

const pingProblem = (typed: string, who: "user" | "role") => {
  const ids = idsIn(typed);
  const wrong = ids.find((id) => !DiscordIds.isId(id));
  if (wrong !== undefined) {
    return `“${wrong.slice(0, 32)}” is not a ${who} ID. Use the number Discord's Copy ${who === "user" ? "User" : "Role"} ID gives.`;
  }
  return ids.length > DiscordIds.MAX ? `At most ${DiscordIds.MAX} ${who} IDs.` : null;
};

/** What a Discord webhook sends and whom it pings, as the API takes it. */
const discordOf = (draft: Draft) => ({
  startsAndStops: draft.startsAndStops,
  deploys: draft.deploys,
  pingUsers: idsIn(draft.pingUsers),
  pingRoles: idsIn(draft.pingRoles),
});

/** Whether two drafts send and ping alike, however their IDs are spaced. */
const sendsAlike = (one: Draft, other: Draft) =>
  JSON.stringify(discordOf(one)) === JSON.stringify(discordOf(other));

/** Discord takes its webhook URL as the secret, and no address. */
const addressed = (kind: Kind) => kind !== "discord";

const tooLong = (draft: Draft) =>
  draft.name.trim().length > MAX_NAME ||
  draft.address.trim().length > MAX_ADDRESS ||
  draft.accessKeyId.trim().length > MAX_ACCESS_KEY_ID ||
  draft.username.trim().length > MAX_USERNAME ||
  draft.secret.length > MAX_SECRET;

const isFilled = (draft: Draft) =>
  draft.name.trim() !== "" &&
  (!addressed(draft.kind) || draft.address.trim() !== "") &&
  (draft.kind !== "s3" || draft.accessKeyId.trim() !== "") &&
  (draft.kind !== "registry" || draft.username.trim() !== "");

const SPACE = /\s/u;

/** "Webhook URL" as a sentence says it: "webhook URL". */
export const lowerFirst = (label: string) => label.charAt(0).toLowerCase() + label.slice(1);

const usernameSpaced = (draft: Draft) =>
  draft.kind === "registry" && SPACE.test(draft.username.trim());

/** Mirrors the server: usernames and credentials cannot hold spaces, even when trimmed. */
export const draftProblems = (draft: Draft, secretLabel: string) => ({
  username: usernameSpaced(draft) ? "The username cannot contain spaces." : null,
  secret: SPACE.test(draft.secret) ? `The ${lowerFirst(secretLabel)} cannot contain spaces.` : null,
  pingUsers: pingProblem(draft.pingUsers, "user"),
  pingRoles: pingProblem(draft.pingRoles, "role"),
});

export const isReady = (draft: Draft, mode: "create" | "edit") =>
  isFilled(draft) &&
  !tooLong(draft) &&
  !usernameSpaced(draft) &&
  !SPACE.test(draft.secret) &&
  pingProblem(draft.pingUsers, "user") === null &&
  pingProblem(draft.pingRoles, "role") === null &&
  (mode === "edit" || draft.secret !== "");

/** Whether saving `draft` would change `integration`: a save with nothing new only bumps its revision. */
export const isChanged = (integration: Integration, draft: Draft) => {
  const seeded = draftOf(integration);
  return (
    draft.name.trim() !== seeded.name ||
    draft.address.trim() !== seeded.address ||
    draft.accessKeyId.trim() !== seeded.accessKeyId ||
    draft.username.trim() !== seeded.username ||
    !sendsAlike(draft, seeded) ||
    draft.secret !== ""
  );
};

/** Plain http:// sends backups unencrypted; the node permits it for LAN stores. */
export const isUnencrypted = (draft: Draft) =>
  draft.kind === "s3" && /^http:\/\//iu.test(draft.address.trim());

export const createOf = (draft: Draft): Schemas["IntegrationCreate"] => ({
  name: draft.name.trim(),
  kind: draft.kind,
  ...(addressed(draft.kind) ? { address: draft.address.trim() } : {}),
  ...(draft.kind === "s3" ? { accessKeyId: draft.accessKeyId.trim() } : {}),
  ...(draft.kind === "registry" ? { username: draft.username.trim() } : {}),
  ...(draft.kind === "discord" ? { discord: discordOf(draft) } : {}),
  credential: draft.secret,
});

export const updateOf = (
  integration: Integration,
  draft: Draft,
  revision: SeenRevision,
): Based<Schemas["IntegrationUpdate"]> => ({
  revision,
  ...(draft.name.trim() === integration.name ? {} : { name: draft.name.trim() }),
  ...(!addressed(integration.kind) || draft.address.trim() === integration.address
    ? {}
    : { address: draft.address.trim() }),
  ...(integration.discord === null || sendsAlike(draft, draftOf(integration))
    ? {}
    : { discord: discordOf(draft) }),
  ...(integration.kind !== "s3" || draft.accessKeyId.trim() === (integration.accessKeyId ?? "")
    ? {}
    : { accessKeyId: draft.accessKeyId.trim() }),
  ...(integration.kind !== "registry" || draft.username.trim() === (integration.username ?? "")
    ? {}
    : { username: draft.username.trim() }),
  ...(draft.secret === "" ? {} : { credential: draft.secret }),
});
