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
}

export const blankDraft = (kind: Kind): Draft => ({
  kind,
  name: "",
  address: "",
  accessKeyId: "",
  username: "",
  secret: "",
});

export const draftOf = (integration: Integration): Draft => ({
  kind: integration.kind,
  name: integration.name,
  address: integration.address,
  accessKeyId: integration.accessKeyId ?? "",
  username: integration.username ?? "",
  secret: "",
});

const tooLong = (draft: Draft) =>
  draft.name.trim().length > MAX_NAME ||
  draft.address.trim().length > MAX_ADDRESS ||
  draft.accessKeyId.trim().length > MAX_ACCESS_KEY_ID ||
  draft.username.trim().length > MAX_USERNAME ||
  draft.secret.length > MAX_SECRET;

const isFilled = (draft: Draft) =>
  draft.name.trim() !== "" &&
  draft.address.trim() !== "" &&
  (draft.kind !== "s3" || draft.accessKeyId.trim() !== "") &&
  (draft.kind !== "registry" || draft.username.trim() !== "");

const SPACE = /\s/u;

const usernameSpaced = (draft: Draft) =>
  draft.kind === "registry" && SPACE.test(draft.username.trim());

/** Mirrors the server: usernames and credentials cannot hold spaces, even when trimmed. */
export const draftProblems = (draft: Draft, secretLabel: string) => ({
  username: usernameSpaced(draft) ? "The username cannot contain spaces." : null,
  secret: SPACE.test(draft.secret)
    ? `The ${secretLabel.toLowerCase()} cannot contain spaces.`
    : null,
});

export const isReady = (draft: Draft, mode: "create" | "edit") =>
  isFilled(draft) &&
  !tooLong(draft) &&
  !usernameSpaced(draft) &&
  !SPACE.test(draft.secret) &&
  (mode === "edit" || draft.secret !== "");

/** Whether saving `draft` would change `integration`: a save with nothing new only bumps its revision. */
export const isChanged = (integration: Integration, draft: Draft) => {
  const seeded = draftOf(integration);
  return (
    draft.name.trim() !== seeded.name ||
    draft.address.trim() !== seeded.address ||
    draft.accessKeyId.trim() !== seeded.accessKeyId ||
    draft.username.trim() !== seeded.username ||
    draft.secret !== ""
  );
};

/** Plain http:// sends backups unencrypted; the node permits it for LAN stores. */
export const isUnencrypted = (draft: Draft) =>
  draft.kind === "s3" && /^http:\/\//iu.test(draft.address.trim());

export const createOf = (draft: Draft): Schemas["IntegrationCreate"] => ({
  name: draft.name.trim(),
  kind: draft.kind,
  address: draft.address.trim(),
  ...(draft.kind === "s3" ? { accessKeyId: draft.accessKeyId.trim() } : {}),
  ...(draft.kind === "registry" ? { username: draft.username.trim() } : {}),
  credential: draft.secret,
});

export const updateOf = (
  integration: Integration,
  draft: Draft,
  revision: SeenRevision,
): Based<Schemas["IntegrationUpdate"]> => ({
  revision,
  ...(draft.name.trim() === integration.name ? {} : { name: draft.name.trim() }),
  ...(draft.address.trim() === integration.address ? {} : { address: draft.address.trim() }),
  ...(integration.kind !== "s3" || draft.accessKeyId.trim() === (integration.accessKeyId ?? "")
    ? {}
    : { accessKeyId: draft.accessKeyId.trim() }),
  ...(integration.kind !== "registry" || draft.username.trim() === (integration.username ?? "")
    ? {}
    : { username: draft.username.trim() }),
  ...(draft.secret === "" ? {} : { credential: draft.secret }),
});
