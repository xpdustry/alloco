import type { Access, Ids } from "@alloco/contract";

type None = Readonly<Record<never, never>>;
type Org = { readonly org: Ids.OrgId };
type Project = { readonly project: Ids.ProjectId };
type Unit = { readonly unit: Ids.UnitId };
type Volume = { readonly volume: Ids.VolumeId };
type AtScope = { readonly scope: Access.Scope };
type InTenant = { readonly scope: Access.TenantScope };
/** Where roles are kept and invites listed: an organisation's own, or the node's. */
export type RoleHome = Org | { readonly scope: typeof Access.NODE_SCOPE };
type Role = { readonly role: Ids.RoleId };
type Row<Id extends string> = { readonly resource: Id };
/** A backup is reached through its volume while that lives, and through its project after. */
type Backup = InTenant & Row<Ids.BackupId>;

/**
 * Target shapes per action; mutators read target IDs from their `Authorized` proof so checked and
 * mutated rows cannot drift apart.
 */
export type ActionTargets = {
  readonly "node.settings.update": None;
  readonly "node.health.read": None;
  readonly "node.operations.read": None;
  readonly "node.alerts.update": Row<Ids.AlertId>;
  readonly "recipe.write": None;
  readonly "org.create": None;
  readonly "org.read": Org;
  readonly "org.update": Org;
  readonly "org.delete": Org;
  readonly "org.setBudget": Org;
  readonly "org.addPortRange": Org;
  readonly "org.releasePortRange": Org & Row<Ids.PortRangeId>;
  readonly "org.setPortRanges": Org;
  readonly "org.setRecipePolicy": Org;
  readonly "org.setDomainVerification": Org;
  readonly "role.list": RoleHome;
  readonly "role.create": RoleHome;
  readonly "role.update": RoleHome &
    Role & { readonly permissions: ReadonlyArray<Access.Permission> };
  readonly "role.delete": RoleHome & Role;
  readonly "member.list": AtScope;
  readonly "member.grant": AtScope & Role & Row<Ids.PersonId>;
  readonly "member.update": Row<Ids.MembershipId> & {
    readonly scope?: Access.Scope;
    readonly role?: Ids.RoleId;
  };
  readonly "member.remove": Row<Ids.MembershipId>;
  readonly "invite.list": RoleHome;
  readonly "invite.create": AtScope & Role;
  readonly "invite.withdraw": Row<Ids.InviteId>;
  readonly "invite.accept": Row<Ids.InviteId>;
  readonly "session.revoke": Row<Ids.SessionId>;
  readonly "pin.update": InTenant;
  readonly "token.list": None;
  readonly "token.mint": { readonly grants: ReadonlyArray<Access.TokenGrant> };
  readonly "token.update": Row<Ids.TokenId> & {
    readonly grants?: ReadonlyArray<Access.TokenGrant>;
  };
  readonly "token.revoke": Row<Ids.TokenId>;
  readonly "share.list": Org;
  readonly "share.create": InTenant;
  readonly "share.revoke": Row<Ids.ShareId>;
  readonly "project.create": Org;
  readonly "project.update": Project;
  readonly "project.delete": Project;
  readonly "unit.create": Project;
  readonly "unit.custom": Project;
  readonly "unit.update": Unit;
  readonly "unit.resize": Unit;
  readonly "unit.delete": Unit;
  readonly "unit.forward": Unit;
  readonly "volume.create": Project;
  readonly "volume.read": Volume;
  readonly "volume.update": Volume;
  readonly "volume.setBackupPolicy": Volume;
  readonly "volume.delete": Volume;
  readonly "volume.restore": Volume;
  /** All of a project's backups, a volume's, or one backup. */
  readonly "backup.list": InTenant | Volume | Backup;
  readonly "backup.create": Volume;
  readonly "backup.delete": Backup;
  readonly "backup.download": Backup;
  readonly "backupPolicy.update": Org;
  readonly "backupPolicy.delete": Org;
  readonly "build.list": Project;
  readonly "build.create": Project;
  readonly "build.cancel": Project & Row<Ids.BuildId>;
  readonly "console.read": Unit;
  readonly "console.write": Unit;
  readonly "console.exec": Unit;
  readonly "power.read": Unit;
  readonly "power.start": Unit;
  readonly "power.stop": Unit;
  readonly "power.restart": Unit;
  readonly "power.redeploy": Unit;
  readonly "power.update": Unit;
  /** Targets the parent project because the unit does not exist yet when creation starts it. */
  readonly "power.startNew": Project;
  /** Where the alert is filed, or the project of a deleted unit it was filed on. */
  readonly "alert.update": InTenant & Row<Ids.AlertId>;
  readonly "alert.updateOwn": Row<Ids.AlertId>;
  readonly "files.read": Unit;
  readonly "files.write": Unit;
  /** Checked alongside `files.write` when the change removes a file or a folder with all in it. */
  readonly "files.remove": Unit;
  readonly "files.saveAndRestart": Unit;
  readonly "config.read": InTenant;
  readonly "config.write": InTenant;
  readonly "secret.reveal": InTenant;
  /** Checked beside `config.write`, or in its place, when a change stores, replaces or removes a secret. */
  readonly "secret.write": InTenant;
  readonly "network.read": InTenant;
  readonly "network.write": InTenant;
  readonly "integration.write": Org;
  readonly "gateway.reconcile": None;
  readonly "access.read": AtScope;
  readonly "person.list": None;
  readonly "person.create": None;
  readonly "person.update": Row<Ids.PersonId>;
  readonly "person.resetPassword": Row<Ids.PersonId>;
  readonly "person.view": Row<Ids.PersonId>;
  readonly "person.revokeSessions": Row<Ids.PersonId>;
  readonly "system.read": None;
  readonly "system.update": None;
  readonly "system.builds.read": None;
  readonly "system.builds.update": None;
  readonly "systemBackup.create": None;
  readonly "systemBackup.delete": Row<Ids.SystemBackupId>;
};

/** Internal system actions not assignable to callers. */
export type SystemAction =
  | "bootstrap.issue"
  | "bootstrap.complete"
  | "session.login"
  /** Noting that a session or token was just used: its only target is that credential. */
  | "credential.used"
  /** A token revoking itself: its only target is the token the request came with. */
  | "token.revokeSelf";
