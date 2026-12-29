/** Every action a call can be weighed by: where it lands and what it takes there. */
import type { Prefix } from "./IdPrefixes.ts";
import type { PermissionId } from "./Permissions.ts";

export interface Rule {
  readonly at: "none" | "org" | "home" | "project" | "unit" | "volume" | "tenant" | "scope";
  /** The kind of row `targets.resource` names. */
  readonly resource?: Prefix;
  /**
   * Each permission is taken where the call lands, or on the project, organisation or node around
   * it when the permission reaches no lower. With `at: "none"` that is the node.
   */
  readonly takes?: ReadonlyArray<PermissionId>;
  /** Taken on every server that mounts the volume. */
  readonly takesOnMounters?: ReadonlyArray<PermissionId>;
  /** A person's own account, or what is only for a person: no token does this, whatever it holds. */
  readonly person?: true;
  /** What the call hands out or takes back, the actor must hold there; or all that `account` holds. */
  readonly ceiling?: "grants" | "account";
  /** Runs a workload that is not a recipe: refused to everyone where only recipes run. */
  readonly custom?: true;
}

export const ACTIONS = {
  "node.settings.update": { at: "none", takes: ["node.settings"] },
  "node.health.read": { at: "none", takes: ["node.read"] },
  "node.operations.read": { at: "none", takes: ["node.read"] },
  "node.alerts.update": { at: "none", resource: "alr", takes: ["node.settings"] },
  "recipe.write": { at: "none", takes: ["node.recipes"] },
  "org.create": { at: "none", takes: ["node.orgs"] },
  "org.read": { at: "org" },
  "org.update": { at: "org", takes: ["org.manage"] },
  "org.delete": { at: "org", takes: ["node.orgs.delete"] },
  "org.setBudget": { at: "org", takes: ["node.orgs"] },
  "org.addPortRange": { at: "org", takes: ["node.orgs"] },
  "org.releasePortRange": { at: "org", resource: "rng", takes: ["node.orgs"] },
  "org.setPortRanges": { at: "org", takes: ["node.orgs"] },
  "org.setRecipePolicy": { at: "org", takes: ["node.orgs"] },
  "org.setDomainVerification": { at: "org", takes: ["node.settings"] },
  "role.list": { at: "home", takes: ["members.read"] },
  "role.create": { at: "home", takes: ["roles.manage"] },
  "role.update": { at: "home", takes: ["roles.manage"], ceiling: "grants" },
  "role.delete": { at: "home", takes: ["roles.manage"] },
  "member.list": { at: "scope", takes: ["members.read"] },
  "member.grant": {
    at: "scope",
    resource: "per",
    takes: ["members.manage"],
    ceiling: "grants",
  },
  "member.update": {
    at: "scope",
    resource: "mem",
    takes: ["members.manage"],
    ceiling: "grants",
  },
  // Nobody removes, demotes or uninvites someone who holds more than they do.
  "member.remove": {
    at: "scope",
    resource: "mem",
    takes: ["members.manage"],
    ceiling: "grants",
  },
  "invite.list": { at: "home", takes: ["members.read"] },
  "invite.create": { at: "scope", takes: ["members.manage"], ceiling: "grants" },
  "invite.withdraw": {
    at: "scope",
    resource: "inv",
    takes: ["members.manage"],
    ceiling: "grants",
  },
  "invite.remove": { at: "home", takes: ["members.manage"] },
  "invite.accept": { at: "none", resource: "inv", person: true },
  "session.revoke": { at: "none", resource: "ses", person: true },
  "pin.update": { at: "tenant", person: true },
  "token.list": { at: "none", person: true },
  "token.mint": { at: "none", person: true, ceiling: "grants" },
  "token.update": { at: "none", resource: "tok", person: true, ceiling: "grants" },
  "token.revoke": { at: "none", resource: "tok", person: true },
  "share.list": { at: "org" },
  "share.create": { at: "tenant", takes: ["shares.manage"] },
  "share.revoke": { at: "scope", resource: "shr", takes: ["shares.manage"] },
  "project.create": { at: "org", takes: ["projects.manage"] },
  "project.update": { at: "project", takes: ["settings.write"] },
  "project.delete": { at: "project", takes: ["projects.manage"] },
  // A recipe server needs only `servers.create`; anything else also checks `unit.custom`.
  "unit.create": { at: "project", takes: ["servers.create"] },
  "unit.custom": { at: "project", takes: ["servers.custom"], custom: true },
  "unit.update": { at: "unit", takes: ["settings.write"] },
  // Checked beside `unit.update` when an edit changes the limits: they spend the budget.
  "unit.resize": { at: "unit", takes: ["servers.resize"] },
  "unit.delete": { at: "unit", takes: ["servers.delete"] },
  "volume.create": { at: "project", takes: ["volumes.manage"] },
  "volume.read": { at: "volume", takes: ["settings.read"] },
  "volume.update": { at: "volume", takes: ["volumes.manage"] },
  // A shorter retention prunes backups, as surely as `backup.delete` does.
  "volume.setBackupPolicy": { at: "volume", takes: ["backups.manage"] },
  "volume.delete": { at: "volume", takes: ["volumes.delete"] },
  "volume.restore": {
    at: "volume",
    takes: ["backups.manage"],
    takesOnMounters: ["power.control"],
  },
  "backup.list": { at: "volume", takes: ["files.read"] },
  "backup.create": { at: "volume", takes: ["files.write"] },
  "backup.delete": { at: "volume", takes: ["backups.manage"] },
  "backup.download": { at: "volume", takes: ["files.read"] },
  "backupPolicy.update": { at: "org", takes: ["org.manage"] },
  "backupPolicy.delete": { at: "org", takes: ["org.manage"] },
  "build.list": { at: "project", takes: ["settings.read"] },
  "build.create": { at: "project", takes: ["servers.custom"], custom: true },
  "build.cancel": { at: "project", resource: "bld", takes: ["servers.custom"] },
  "console.read": { at: "unit", takes: ["console.read"] },
  "console.write": { at: "unit", takes: ["console.send"] },
  // A command in the container runs what no recipe vetted.
  "console.exec": { at: "unit", takes: ["console.exec"], custom: true },
  "power.read": { at: "unit", takes: ["status.read"] },
  "power.start": { at: "unit", takes: ["power.control"] },
  "power.stop": { at: "unit", takes: ["power.control"] },
  "power.restart": { at: "unit", takes: ["power.control"] },
  "power.update": { at: "unit", takes: ["power.update"] },
  "power.startNew": { at: "project", takes: ["power.control"] },
  "alert.update": { at: "tenant", resource: "alr", takes: ["power.control"] },
  "alert.updateOwn": { at: "none", resource: "alr", person: true },
  "files.read": { at: "unit", takes: ["files.read"] },
  "files.write": { at: "unit", takes: ["files.write"] },
  "files.remove": { at: "unit", takes: ["files.write"] },
  "files.saveAndRestart": { at: "unit", takes: ["files.write", "power.control"] },
  "config.read": { at: "tenant", takes: ["settings.read"] },
  "config.write": { at: "tenant", takes: ["settings.write"] },
  // Whoever may write a secret may read it back, a token included.
  "secret.reveal": { at: "tenant", takes: ["secrets.manage"] },
  "secret.write": { at: "tenant", takes: ["secrets.manage"] },
  "network.read": { at: "tenant", takes: ["status.read"] },
  "network.write": { at: "tenant", takes: ["network.manage"] },
  "integration.write": { at: "org", takes: ["org.manage"] },
  "gateway.reconcile": { at: "none", takes: ["node.settings"] },
  "access.read": { at: "scope", takes: ["members.read"] },
  "person.list": { at: "none", takes: ["members.read"] },
  "person.create": { at: "none", takes: ["people.manage"] },
  "person.update": { at: "none", resource: "per", takes: ["people.manage"] },
  // A new password and a view are both a way in as that person.
  "person.resetPassword": {
    at: "none",
    resource: "per",
    person: true,
    takes: ["people.impersonate"],
    ceiling: "account",
  },
  "person.view": {
    at: "none",
    resource: "per",
    person: true,
    takes: ["people.impersonate"],
    ceiling: "account",
  },
  "person.revokeSessions": { at: "none", resource: "per", takes: ["people.manage"] },
  "system.read": { at: "none", takes: ["node.read"] },
  "system.update": { at: "none", takes: ["node.settings"] },
  "system.builds.read": { at: "none", takes: ["node.read"] },
  "system.builds.update": { at: "none", takes: ["node.recipes"] },
  "systemBackup.create": { at: "none", takes: ["node.settings"] },
  "systemBackup.delete": { at: "none", resource: "sbk", takes: ["node.settings"] },
  // The key opens every secret the node stores: only for a person who could read them all.
  "masterKey.manage": {
    at: "none",
    person: true,
    takes: ["node.settings", "people.impersonate", "secrets.manage"],
  },
} as const satisfies Readonly<Record<string, Rule>>;

export type Action = keyof typeof ACTIONS;

export const ruleOf = (action: Action): Rule => ACTIONS[action];
