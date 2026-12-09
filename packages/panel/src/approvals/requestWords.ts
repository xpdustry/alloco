import { IdPrefixes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { humanize } from "../operations/words.ts";
import { CATEGORIES, LEVEL_LABELS } from "../org/grid.ts";

type Action = Schemas["Action"];

const ACTION_WORDS: Readonly<Record<Action, string>> = {
  "node.settings.update": "update node settings",
  "node.health.read": "view node health",
  "recipe.write": "edit a recipe",
  "org.create": "create an organisation",
  "org.read": "view an organisation",
  "org.update": "update an organisation",
  "org.delete": "delete an organisation",
  "org.setBudget": "update an organisation's budget",
  "org.addPortRange": "add a port range",
  "org.releasePortRange": "release a port range",
  "org.setPortRanges": "update an organisation's port ranges",
  "org.setRecipePolicy": "update an organisation's recipe policy",
  "role.list": "list roles",
  "role.create": "create a role",
  "role.update": "update a role",
  "role.delete": "delete a role",
  "member.list": "list members",
  "member.grant": "add a member",
  "member.update": "change a member's role",
  "member.remove": "remove a member",
  "invite.list": "list invites",
  "invite.create": "invite a member",
  "invite.withdraw": "revoke an invite",
  "invite.accept": "accept an invite",
  "session.revoke": "revoke a session",
  "token.list": "list agent tokens",
  "token.mint": "create an agent token",
  "token.update": "update an agent token",
  "token.revoke": "revoke an agent token",
  "request.list": "list approval requests",
  "request.decide": "respond to an approval request",
  "share.list": "list shares",
  "share.create": "share access",
  "share.revoke": "revoke a share",
  "project.create": "create a project",
  "project.update": "update a project",
  "project.delete": "delete a project",
  "unit.create": "create a server",
  "unit.custom": "run a server that is not a recipe",
  "unit.update": "update a server",
  "unit.delete": "delete a server",
  "volume.create": "create a volume",
  "volume.update": "update a volume",
  "volume.setBackupPolicy": "update a volume's backup policy",
  "volume.delete": "delete a volume",
  "volume.restore": "restore a volume from a backup",
  "backup.list": "list backups",
  "backup.create": "create a backup",
  "backup.delete": "delete a backup",
  "backup.download": "download a backup",
  "build.list": "list builds",
  "build.create": "start a build",
  "build.cancel": "cancel a build",
  "console.read": "view a server's console",
  "console.write": "send commands to a server's console",
  "power.read": "view a server's power state",
  "power.start": "start a server",
  "power.stop": "stop a server",
  "power.restart": "restart a server",
  "power.redeploy": "redeploy a server",
  "power.update": "update a server's image",
  "power.startNew": "start a new server",
  "files.read": "view a server's files",
  "files.write": "edit a server's files",
  "files.saveAndRestart": "save files and restart a server",
  "config.read": "view a server's settings",
  "config.write": "update a server's settings",
  "secret.reveal": "reveal a secret",
  "network.read": "view a server's ports and domains",
  "network.write": "update a server's ports and domains",
  "access.read": "view access permissions",
  "person.list": "list people",
  "person.create": "add a person",
  "person.update": "update a person",
  "person.resetPassword": "reset a person's password",
  "person.revokeSessions": "sign a person out of all sessions",
  "system.read": "view node system details",
  "system.update": "update alloco to a new release",
  "systemBackup.create": "create a node backup",
  "systemBackup.delete": "delete a node backup",
};

const WORDS_BY_ACTION: ReadonlyMap<string, string> = new Map(Object.entries(ACTION_WORDS));

export const actionWords = (action: string): string =>
  WORDS_BY_ACTION.get(action) ?? humanize(action).toLowerCase();

export const actionTitle = (action: string): string => {
  const words = actionWords(action);
  return words === "" ? "" : `${words.slice(0, 1).toUpperCase()}${words.slice(1)}`;
};

export type RefKind = "org" | "project" | "unit" | "volume" | "role" | "person" | "node";

export interface Ref {
  readonly kind: RefKind;
  readonly id: string;
}

const PREFIXES: { readonly [P in IdPrefixes.Prefix]?: RefKind } = {
  org: "org",
  prj: "project",
  unt: "unit",
  vol: "volume",
  rol: "role",
  per: "person",
};

const isNamed = (prefix: string): prefix is keyof typeof PREFIXES =>
  Object.hasOwn(PREFIXES, prefix);

const refOfId = (id: string): Ref | null => {
  const prefix = IdPrefixes.prefixOf(id);
  const kind = isNamed(prefix) ? PREFIXES[prefix] : undefined;
  return kind === undefined ? null : { kind, id };
};

const SCOPE_KINDS: Readonly<Record<IdPrefixes.ScopeKind, RefKind>> = {
  org: "org",
  project: "project",
  unit: "unit",
};

const isScopeKind = (kind: string): kind is IdPrefixes.ScopeKind =>
  Object.hasOwn(SCOPE_KINDS, kind);

const refOfScope = (scope: string): Ref | null => {
  if (scope === "node") return { kind: "node", id: "node" };
  const at = scope.indexOf(":");
  const kind = scope.slice(0, at);
  return at < 0 || !isScopeKind(kind) ? null : { kind: SCOPE_KINDS[kind], id: scope.slice(at + 1) };
};

export const KIND_WORDS: Readonly<Record<RefKind, string>> = {
  org: "Organisation",
  project: "Project",
  unit: "Server",
  volume: "Volume",
  role: "Role",
  person: "Person",
  node: "Node",
};

export interface TargetLine {
  readonly key: string;
  readonly label: string;
  readonly value: { readonly ref: Ref } | { readonly text: string };
}

const TARGET_LABELS: Readonly<Record<keyof Schemas["Targets"], string>> = {
  org: "Organisation",
  project: "Project",
  unit: "Server",
  volume: "Volume",
  role: "Role",
  scope: "Scope",
  origin: "Source",
  levels: "Permissions",
  grants: "Grants",
  resource: "Resource",
};

const levelsText = (levels: Schemas["Levels"]) =>
  CATEGORIES.map((category) => `${category.label} ${LEVEL_LABELS[levels[category.id]]}`).join(", ");

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

type Targets = Schemas["Targets"];
type LineValue = TargetLine["value"];

const named = (ref: Ref | null, text: string): LineValue => (ref === null ? { text } : { ref });
const maybe = <T>(value: T | undefined, read: (value: T) => LineValue) =>
  value === undefined ? null : read(value);
const idOf =
  (kind: RefKind) =>
  (id: string): LineValue => ({ ref: { kind, id } });
const scopeLine = (scope: string) => named(refOfScope(scope), scope);

const READERS: ReadonlyArray<readonly [keyof Targets, (targets: Targets) => LineValue | null]> = [
  ["org", (targets) => maybe(targets.org, idOf("org"))],
  ["project", (targets) => maybe(targets.project, idOf("project"))],
  ["unit", (targets) => maybe(targets.unit, idOf("unit"))],
  ["volume", (targets) => maybe(targets.volume, idOf("volume"))],
  ["role", (targets) => maybe(targets.role, idOf("role"))],
  ["scope", (targets) => maybe(targets.scope, scopeLine)],
  ["origin", (targets) => maybe(targets.origin, scopeLine)],
  ["levels", (targets) => maybe(targets.levels, (levels) => ({ text: levelsText(levels) }))],
  [
    "grants",
    (targets) => maybe(targets.grants, (grants) => ({ text: plural(grants.length, "grant") })),
  ],
  ["resource", (targets) => maybe(targets.resource, (id) => named(refOfId(id), id))],
];

export const targetLines = (targets: Targets): ReadonlyArray<TargetLine> =>
  READERS.flatMap(([key, read]) => {
    const value = read(targets);
    return value === null ? [] : [{ key, label: TARGET_LABELS[key], value }];
  });

export const homeOf = (targets: Schemas["Targets"]) => {
  const scope = targets.scope === undefined ? null : refOfScope(targets.scope);
  const inScope = (kind: RefKind) => (scope?.kind === kind ? scope.id : undefined);
  return {
    org: targets.org ?? inScope("org"),
    project: targets.project ?? inScope("project"),
    unit: targets.unit ?? inScope("unit"),
  };
};

export const constraintLines = (constraints: Schemas["Constraints"]): ReadonlyArray<TargetLine> =>
  Object.entries(constraints).map(([key, value]) => ({
    key,
    label: humanize(key),
    value: { text: String(value) },
  }));
