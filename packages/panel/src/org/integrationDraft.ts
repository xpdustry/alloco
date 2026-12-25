import { DiscordIds, Gateway } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { filled, firstOf, rowProblems } from "../ui/valueRows.ts";

export const MAX_NAME = 64;
export const MAX_ADDRESS = 253;
export const MAX_ACCESS_KEY_ID = 128;
export const MAX_USERNAME = 256;

export const IntegrationDraft = Schema.Struct({
  kind: Gateway.IntegrationKind,
  name: Schema.String,
  address: Schema.String,
  accessKeyId: Schema.String,
  username: Schema.String,
  secret: Schema.String,
  startsAndStops: Schema.Boolean,
  deploys: Schema.Boolean,
  pingUsers: Schema.Array(Schema.String),
  pingRoles: Schema.Array(Schema.String),
});
export type IntegrationDraft = typeof IntegrationDraft.Type;

export const blankIntegration = (kind: Gateway.IntegrationKind): IntegrationDraft => ({
  kind,
  name: "",
  address: "",
  accessKeyId: "",
  username: "",
  secret: "",
  startsAndStops: false,
  deploys: false,
  pingUsers: [],
  pingRoles: [],
});

export const integrationDraftOf = (integration: Gateway.Integration): IntegrationDraft => ({
  kind: integration.kind,
  name: integration.name,
  address: integration.address,
  accessKeyId: integration.accessKeyId ?? "",
  username: integration.username ?? "",
  secret: "",
  startsAndStops: integration.discord?.startsAndStops ?? false,
  deploys: integration.discord?.deploys ?? false,
  pingUsers: integration.discord?.pingUsers ?? [],
  pingRoles: integration.discord?.pingRoles ?? [],
});

const pingProblems = (rows: ReadonlyArray<string>, who: "user" | "role") =>
  rowProblems(
    rows,
    (id) =>
      DiscordIds.isId(id)
        ? null
        : `“${id.slice(0, 32)}” is not a ${who} ID. Use the number Discord's Copy ${Str.capitalize(who)} ID gives.`,
    { noun: `${who} ID`, max: DiscordIds.MAX },
  );

const choicesOf = (draft: IntegrationDraft) => ({
  startsAndStops: draft.startsAndStops,
  deploys: draft.deploys,
  pingUsers: [...new Set(filled(draft.pingUsers))],
  pingRoles: [...new Set(filled(draft.pingRoles))],
});

const SPACE = /\s/u;

export const lowerFirst = (label: string) =>
  /^[A-Z]{2}/u.test(label) ? label : `${label.charAt(0).toLowerCase()}${label.slice(1)}`;

export const integrationProblems = (draft: IntegrationDraft, secretLabel: string) => ({
  username:
    draft.kind === "registry" && SPACE.test(draft.username.trim())
      ? "The username cannot contain spaces."
      : null,
  secret: SPACE.test(draft.secret) ? `The ${lowerFirst(secretLabel)} cannot contain spaces.` : null,
  pingUsers: pingProblems(draft.pingUsers, "user"),
  pingRoles: pingProblems(draft.pingRoles, "role"),
});

export const firstIntegrationProblem = (draft: IntegrationDraft, secretLabel: string) => {
  const problems = integrationProblems(draft, secretLabel);
  return (
    problems.username ??
    problems.secret ??
    firstOf(problems.pingUsers) ??
    firstOf(problems.pingRoles)
  );
};

export const isIntegrationReady = (draft: IntegrationDraft, mode: "create" | "edit") =>
  Str.isNonEmpty(draft.name.trim()) &&
  (draft.kind === "discord" || Str.isNonEmpty(draft.address.trim())) &&
  (draft.kind !== "s3" || Str.isNonEmpty(draft.accessKeyId.trim())) &&
  (draft.kind !== "registry" || Str.isNonEmpty(draft.username.trim())) &&
  (mode === "edit" || Str.isNonEmpty(draft.secret)) &&
  firstIntegrationProblem(draft, "secret") === null;

export const isUnencrypted = (draft: IntegrationDraft) =>
  draft.kind === "s3" && /^http:\/\//iu.test(draft.address.trim());

export const integrationCreateOf = (draft: IntegrationDraft): Gateway.IntegrationCreate => ({
  name: draft.name.trim(),
  kind: draft.kind,
  ...(draft.kind === "discord" ? { discord: choicesOf(draft) } : { address: draft.address.trim() }),
  ...(draft.kind === "s3" ? { accessKeyId: draft.accessKeyId.trim() } : {}),
  ...(draft.kind === "registry" ? { username: draft.username.trim() } : {}),
  credential: draft.secret,
});

export const integrationUpdateOf = (
  base: Gateway.Integration,
  draft: IntegrationDraft,
): Gateway.IntegrationUpdate => {
  const seed = integrationDraftOf(base);
  const changed = (key: "name" | "address" | "accessKeyId" | "username") =>
    draft[key].trim() === seed[key] ? {} : { [key]: draft[key].trim() };
  return {
    revision: base.revision,
    ...changed("name"),
    ...(base.kind === "discord" ? {} : changed("address")),
    ...(base.kind === "s3" ? changed("accessKeyId") : {}),
    ...(base.kind === "registry" ? changed("username") : {}),
    ...(base.kind === "discord" && !Equal.equals(choicesOf(draft), choicesOf(seed))
      ? { discord: choicesOf(draft) }
      : {}),
    ...(Str.isEmpty(draft.secret) ? {} : { credential: draft.secret }),
  };
};
