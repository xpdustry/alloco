import type { Access, Ids } from "@alloco/contract";

export type NoTargets = Readonly<Record<PropertyKey, never>>;
type Org = { readonly org: Ids.OrgId };
type Project = { readonly project: Ids.ProjectId };
type Unit = { readonly unit: Ids.UnitId };
type Volume = { readonly volume: Ids.VolumeId };
type AtScope = { readonly scope: Access.Scope };
type InTenant = { readonly scope: Access.TenantScope };
export type RoleHome = Org | { readonly scope: typeof Access.NODE_SCOPE };
type Role = { readonly role: Ids.RoleId };
type Row<Id extends string> = { readonly resource: Id };
type Backup = InTenant & Row<Ids.BackupId>;

export type ExactActionTargets<
  T extends Readonly<Record<Access.Action, Access.Targets>> &
    ([Exclude<keyof T, Access.Action>] extends [never] ? unknown : never),
> = T;

export type ActionTargets = ExactActionTargets<{
  readonly "node.settings.update": NoTargets;
  readonly "node.health.read": NoTargets;
  readonly "node.operations.read": NoTargets;
  readonly "node.alerts.update": Row<Ids.AlertId>;
  readonly "recipe.write": NoTargets;
  readonly "org.create": NoTargets;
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
  readonly "invite.remove": RoleHome;
  readonly "invite.accept": Row<Ids.InviteId>;
  readonly "session.revoke": Row<Ids.SessionId>;
  readonly "pin.update": InTenant;
  readonly "token.list": NoTargets;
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
  readonly "volume.acceptDirectory": Volume;
  readonly "volume.restore": Volume;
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
  readonly "power.update": Unit;
  readonly "power.startNew": Project;
  readonly "alert.update": InTenant & Row<Ids.AlertId>;
  readonly "alert.updateOwn": Row<Ids.AlertId>;
  readonly "files.read": Unit;
  readonly "files.write": Unit;
  readonly "files.remove": Unit;
  readonly "files.saveAndRestart": Unit;
  readonly "config.read": InTenant;
  readonly "config.write": InTenant;
  readonly "secret.reveal": InTenant;
  readonly "secret.write": InTenant;
  readonly "network.read": InTenant;
  readonly "network.write": InTenant;
  readonly "integration.write": Org;
  readonly "gateway.reconcile": NoTargets;
  readonly "access.read": AtScope;
  readonly "person.list": NoTargets;
  readonly "person.create": NoTargets;
  readonly "person.update": Row<Ids.PersonId>;
  readonly "person.resetPassword": Row<Ids.PersonId>;
  readonly "person.view": Row<Ids.PersonId>;
  readonly "person.revokeSessions": Row<Ids.PersonId>;
  readonly "system.read": NoTargets;
  readonly "system.update": NoTargets;
  readonly "system.builds.read": NoTargets;
  readonly "system.builds.update": NoTargets;
  readonly "systemBackup.create": NoTargets;
  readonly "systemBackup.delete": Row<Ids.SystemBackupId>;
  readonly "masterKey.manage": NoTargets;
}>;

export type SystemAction =
  | "bootstrap.issue"
  | "bootstrap.complete"
  | "session.login"
  | "credential.used"
  | "token.revokeSelf";
