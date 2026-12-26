/**
 * Every `/v1` endpoint says how the CLI and MCP reach it, or why one of them does not. A new
 * endpoint fails here until it has an entry in {@link PARITY}, keyed `group.endpoint`: the command
 * as typed after `alloco`, and the tool's name, or `{ excluded: reason }` in either place.
 */
import { Api } from "@alloco/contract";
import { tools } from "@alloco/mcp/McpToolkit.ts";
import { command } from "@alloco/server/app/Cli.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import type { Command } from "effect/cli";
import { HttpApi } from "effect/http-api";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";

type Coverage = string | { readonly excluded: string };

const not = (excluded: string) => ({ excluded });

const ACCOUNT = not("A person's own sign-in; an agent acts on its token.");
const ACCOUNTS = not("Account changes stay in the CLI and panel.");
const VIEWING = not("The panel shows the node as someone else sees it; a token views as nobody.");
const PINS = not("Pins arrange the panel for one person.");
const TOKENS = not(
  "Only a signed-in person lists, mints or changes tokens: an agent asks for more with alloco_token_extend_url.",
);
const PAIRING = not("A person decides in the panel what an agent asking for a token gets.");
const PROBE = not("An unauthenticated probe; alloco_node_health reports the node's checks.");
const BINARY = not("Binary transfers stay in the CLI.");
const SETUP = not("First-run and sign-up flows belong to the panel.");
const NODE = not("No tool yet: node administration stays in the CLI and panel.");
const MASTER_KEY = not("Only a signed-in node admin handles the master key, never an agent.");
const HOUSEKEEPING = not("No tool yet: renaming and deleting these stays in the CLI and panel.");
const SETTINGS = not("No tool yet: set in the CLI or panel.");
const PREVIEW = not("The panel shows images, video and audio inline; download them to keep them.");
const DRAFT = not("The panel previews a file's text while a person edits it.");
const PANEL_LINK = not("Panel navigation resolves short links. Agents already have full IDs.");

const PARITY: Readonly<Record<string, { readonly cli: Coverage; readonly mcp: Coverage }>> = {
  "alerts.listAlerts": { cli: "alert list", mcp: "alloco_alerts_list" },
  "alerts.acknowledgeAlert": { cli: "alert acknowledge", mcp: "alloco_alert_update" },
  "alerts.resolveAlert": { cli: "alert resolve", mcp: "alloco_alert_update" },

  "health.live": { cli: "health", mcp: PROBE },
  "health.ready": { cli: "health ready", mcp: PROBE },
  "health.nodeStatus": { cli: "health status", mcp: "alloco_node_status" },

  "auth.logout": { cli: "auth logout", mcp: ACCOUNT },
  "auth.me": { cli: "auth whoami", mcp: ACCOUNT },
  "auth.stopViewing": { cli: VIEWING, mcp: VIEWING },
  "auth.listPins": { cli: PINS, mcp: PINS },
  "auth.updatePin": { cli: PINS, mcp: PINS },
  "auth.listSessions": { cli: "auth sessions list", mcp: ACCOUNT },
  "auth.revokeSession": { cli: "auth sessions revoke", mcp: ACCOUNT },
  "auth.acceptInvite": { cli: "invite accept", mcp: ACCOUNT },
  "auth.bootstrap": { cli: SETUP, mcp: SETUP },
  "auth.login": { cli: "auth login", mcp: ACCOUNT },
  "auth.previewInvite": { cli: "invite preview", mcp: ACCOUNT },
  "auth.signUp": { cli: SETUP, mcp: SETUP },
  "auth.startPairing": { cli: "mcp setup", mcp: ACCOUNT },
  "auth.claimPairing": { cli: "mcp setup", mcp: ACCOUNT },
  "auth.previewPairing": { cli: PAIRING, mcp: PAIRING },
  "auth.approvePairing": { cli: PAIRING, mcp: PAIRING },
  "auth.denyPairing": { cli: PAIRING, mcp: PAIRING },

  "access.listOrganisations": { cli: "org list", mcp: "alloco_overview" },
  "access.createOrganisation": { cli: "org create", mcp: "alloco_org_create" },
  "access.getOrganisation": { cli: "org get", mcp: "alloco_port_ranges_list" },
  "access.updateOrganisation": { cli: "org rename", mcp: HOUSEKEEPING },
  "access.deleteOrganisation": { cli: "org delete", mcp: HOUSEKEEPING },
  "access.setBudget": { cli: "org budget", mcp: "alloco_org_budget" },
  "access.setRecipePolicy": { cli: "org recipe-policy", mcp: SETTINGS },
  "access.addPortRange": {
    cli: "org port-range add",
    mcp: not("alloco_port_ranges_set replaces the whole list."),
  },
  "access.setPortRanges": { cli: "org port-range set", mcp: "alloco_port_ranges_set" },
  "access.releasePortRange": {
    cli: "org port-range release",
    mcp: not("alloco_port_ranges_set replaces the whole list."),
  },
  "access.listRoles": { cli: "role list", mcp: "alloco_roles_list" },
  "access.createRole": { cli: "role create", mcp: "alloco_role_create" },
  "access.duplicateRole": { cli: "role duplicate", mcp: "alloco_role_duplicate" },
  "access.updateRole": { cli: "role update", mcp: "alloco_role_update" },
  "access.deleteRole": { cli: "role delete", mcp: "alloco_role_delete" },
  "access.listMemberships": { cli: "member list", mcp: "alloco_members_list" },
  "access.grantMembership": { cli: "member grant", mcp: "alloco_member_grant" },
  "access.updateMembership": { cli: "member update", mcp: "alloco_member_update" },
  "access.removeMembership": { cli: "member remove", mcp: "alloco_member_remove" },
  "access.listInvites": { cli: "invite list", mcp: "alloco_invites_list" },
  "access.listNodeInvites": { cli: "invite list", mcp: "alloco_invites_list" },
  "access.createInvite": { cli: "invite create", mcp: "alloco_invite_create" },
  "access.withdrawInvite": { cli: "invite withdraw", mcp: "alloco_invite_withdraw" },
  "access.removeInvite": { cli: "invite remove", mcp: "alloco_invite_remove" },
  "access.removeNodeInvite": { cli: "invite remove", mcp: "alloco_invite_remove" },
  "access.clearInvites": { cli: "invite clear", mcp: "alloco_invites_clear" },
  "access.clearNodeInvites": { cli: "invite clear", mcp: "alloco_invites_clear" },
  "access.listNodeRoles": { cli: "role list", mcp: "alloco_roles_list" },
  "access.createNodeRole": { cli: "role create", mcp: NODE },
  "access.duplicateNodeRole": { cli: "role duplicate", mcp: NODE },
  "access.updateNodeRole": { cli: "role update", mcp: NODE },
  "access.deleteNodeRole": { cli: "role delete", mcp: NODE },
  "access.listTokens": { cli: "token list", mcp: TOKENS },
  "access.mintToken": { cli: "token mint", mcp: TOKENS },
  "access.updateToken": { cli: "token update", mcp: TOKENS },
  "access.revokeToken": { cli: "token revoke", mcp: TOKENS },
  "access.listShares": { cli: "share list", mcp: "alloco_shares_list" },
  "access.createShare": { cli: "share create", mcp: "alloco_share_create" },
  "access.revokeShare": { cli: "share revoke", mcp: "alloco_share_revoke" },
  "access.check": { cli: "check", mcp: "alloco_capabilities_check" },

  "catalog.listProjects": { cli: "project list", mcp: "alloco_overview" },
  "catalog.createProject": { cli: "project create", mcp: "alloco_project_create" },
  "catalog.getProject": { cli: "project get", mcp: not("alloco_overview lists every project.") },
  "catalog.updateProject": { cli: "project rename", mcp: HOUSEKEEPING },
  "catalog.deleteProject": { cli: "project delete", mcp: HOUSEKEEPING },
  "catalog.listUnits": { cli: "unit list", mcp: "alloco_overview" },
  "catalog.createUnit": { cli: "unit create", mcp: "alloco_unit_create" },
  "catalog.getUnit": { cli: "unit get", mcp: "alloco_unit_get" },
  "catalog.updateUnit": { cli: "unit edit", mcp: "alloco_unit_edit" },
  "catalog.deleteUnit": { cli: "unit delete", mcp: "alloco_unit_delete" },
  "catalog.draftUnitRecipe": { cli: "unit recipe-draft", mcp: NODE },
  "catalog.listPorts": { cli: "port list", mcp: "alloco_unit_get" },
  "catalog.addPort": { cli: "port add", mcp: "alloco_ports_edit" },
  "catalog.updatePort": { cli: "port edit", mcp: "alloco_ports_edit" },
  "catalog.removePort": { cli: "port remove", mcp: "alloco_ports_edit" },
  "catalog.listProjectVariables": { cli: "variable list", mcp: "alloco_variables_list" },
  "catalog.editProjectVariables": { cli: "variable set", mcp: "alloco_variables_edit" },
  "catalog.revealProjectSecret": {
    cli: "variable reveal",
    mcp: not("Secret values never leave through a tool."),
  },
  "catalog.listUnitVariables": { cli: "variable list", mcp: "alloco_variables_list" },
  "catalog.editUnitVariables": { cli: "variable set", mcp: "alloco_variables_edit" },
  "catalog.revealUnitSecret": {
    cli: "variable reveal",
    mcp: not("Secret values never leave through a tool."),
  },
  "catalog.listRecipes": { cli: "recipe list", mcp: "alloco_recipes_list" },
  "catalog.checkRecipe": { cli: "recipe check", mcp: NODE },
  "catalog.createRecipe": { cli: "recipe create", mcp: NODE },
  "catalog.getRecipe": { cli: "recipe get", mcp: "alloco_recipe_get" },
  "catalog.listRecipeRevisions": {
    cli: "recipe revisions",
    mcp: not("alloco_recipe_get reads the latest revision, or one by ID."),
  },
  "catalog.getRecipeRevision": { cli: "recipe yaml", mcp: "alloco_recipe_get" },
  "catalog.updateRecipe": { cli: "recipe update", mcp: NODE },
  "catalog.deleteRecipe": { cli: "recipe delete", mcp: NODE },
  "catalog.resolveLink": { cli: PANEL_LINK, mcp: PANEL_LINK },
  "catalog.getResourceParent": {
    cli: "port edit",
    mcp: not("Tools take the parent's ID, which the read tools give."),
  },
  "catalog.getNode": { cli: "system node", mcp: NODE },
  "catalog.getNodeHealth": { cli: "health node", mcp: "alloco_node_health" },

  "storage.listVolumes": { cli: "volume list", mcp: "alloco_volumes_list" },
  "storage.createVolume": { cli: "volume create", mcp: "alloco_volume_edit" },
  "storage.getVolume": { cli: "volume get", mcp: "alloco_volumes_list" },
  "storage.previewVolumeFiles": { cli: "volume accept-files", mcp: "alloco_volume_edit" },
  "storage.acceptVolumeFiles": {
    cli: "volume accept-files",
    mcp: not(
      "Only a person may accept incomplete files. MCP previews them and gives the CLI command.",
    ),
  },
  "storage.updateVolumeCap": { cli: "volume cap", mcp: "alloco_volume_edit" },
  "storage.deleteVolume": { cli: "volume delete", mcp: "alloco_volume_edit" },
  "storage.getVolumeDirectory": { cli: "volume accept-directory", mcp: "alloco_volume_directory" },
  "storage.acceptVolumeDirectory": {
    cli: "volume accept-directory",
    mcp: not("Only a person may accept a directory. MCP shows it and gives the CLI command."),
  },
  "storage.setVolumeBackupPolicy": { cli: "volume backup-policy", mcp: SETTINGS },
  "storage.getVolumeUsage": { cli: "volume usage", mcp: SETTINGS },
  "storage.listManagedFiles": { cli: "managed-file list", mcp: "alloco_managed_files_list" },
  "storage.createManagedFile": { cli: "managed-file create", mcp: "alloco_managed_files_edit" },
  "storage.previewManagedFile": { cli: DRAFT, mcp: DRAFT },
  "storage.updateManagedFile": { cli: "managed-file edit", mcp: "alloco_managed_files_edit" },
  "storage.deleteManagedFile": { cli: "managed-file delete", mcp: "alloco_managed_files_edit" },
  "storage.listKeyPatches": { cli: "key-patch list", mcp: SETTINGS },
  "storage.setKeyPatch": { cli: "key-patch set", mcp: SETTINGS },
  "storage.deleteKeyPatch": { cli: "key-patch delete", mcp: SETTINGS },

  "runtime.startUnit": { cli: "unit start", mcp: "alloco_unit_power" },
  "runtime.stopUnit": { cli: "unit stop", mcp: "alloco_unit_power" },
  "runtime.restartUnit": { cli: "unit restart", mcp: "alloco_unit_power" },
  "runtime.getUnitSource": { cli: "unit source", mcp: "alloco_unit_source" },
  "runtime.deployUnit": { cli: "unit deploy", mcp: "alloco_unit_deploy" },
  "runtime.runInstall": { cli: "unit install", mcp: "alloco_unit_recipe" },
  "runtime.runUpdate": { cli: "unit update", mcp: "alloco_unit_recipe" },
  "runtime.runReinstall": { cli: "unit reinstall", mcp: "alloco_unit_recipe" },
  "runtime.cancelUnitWait": { cli: "unit cancel-wait", mcp: "alloco_unit_power" },
  "runtime.getUnitMetrics": { cli: "unit metrics", mcp: "alloco_unit_metrics" },
  "runtime.listUnitRuns": { cli: "unit runs", mcp: "alloco_unit_runs" },
  "runtime.readRunLogs": { cli: "unit logs", mcp: "alloco_run_logs" },
  "runtime.getOrganisationUsage": { cli: "org usage", mcp: SETTINGS },
  "runtime.recheckNodeHealth": { cli: "health recheck", mcp: NODE },

  "operations.listOperations": { cli: "operation list", mcp: "alloco_operations_list" },
  "operations.getOperation": { cli: "operation get", mcp: "alloco_operation_get" },
  "operations.readOperationLog": { cli: "operation log", mcp: "alloco_operation_get" },
  "operations.cancelOperation": { cli: "operation cancel", mcp: "alloco_operation_cancel" },
  "operations.recoverOperation": { cli: "operation recover", mcp: "alloco_operation_recover" },

  "history.listHistory": { cli: "history list", mcp: "alloco_history_list" },

  "console.sendConsoleCommand": { cli: "unit console send", mcp: "alloco_console_send" },
  "console.readConsoleOutput": { cli: "unit console output", mcp: "alloco_console_output" },
  "console.execInUnit": { cli: "unit exec", mcp: "alloco_unit_exec" },

  "gateway.listIntegrations": { cli: "integration list", mcp: "alloco_integrations_list" },
  "gateway.createIntegration": { cli: "integration create", mcp: "alloco_integrations_edit" },
  "gateway.updateIntegration": { cli: "integration update", mcp: "alloco_integrations_edit" },
  "gateway.testIntegration": { cli: "integration test", mcp: "alloco_integrations_edit" },
  "gateway.deleteIntegration": { cli: "integration delete", mcp: "alloco_integrations_edit" },
  "gateway.readAccessLog": { cli: "unit access-log", mcp: "alloco_access_log" },
  "gateway.listDomains": { cli: "domain list", mcp: "alloco_unit_get" },
  "gateway.claimDomain": { cli: "domain claim", mcp: "alloco_domains_edit" },
  "gateway.updateDomain": { cli: "domain update", mcp: "alloco_domains_edit" },
  "gateway.releaseDomain": { cli: "domain release", mcp: "alloco_domains_edit" },
  "gateway.retryDomain": { cli: "domain retry", mcp: "alloco_domains_edit" },
  "gateway.verifyDomain": { cli: "domain verify", mcp: "alloco_domains_edit" },
  "gateway.getOrgDomainVerification": {
    cli: "org domain-verification show",
    mcp: "alloco_domain_verification_get",
  },
  "gateway.setOrgDomainVerification": {
    cli: "org approved-domains add",
    mcp: "alloco_domain_verification_edit",
  },
  "gateway.revokeProvenZone": {
    cli: "org domain-verification revoke-zone",
    mcp: "alloco_domain_verification_edit",
  },
  "gateway.getDomainSettings": {
    cli: "gateway domain-settings get",
    mcp: "alloco_system_domains_get",
  },
  "gateway.updateDomainSettings": {
    cli: "gateway domain-settings set",
    mcp: "alloco_system_domains_set",
  },
  "gateway.getGateway": { cli: "gateway status", mcp: NODE },
  "gateway.setPanelHostname": { cli: "gateway panel-hostname", mcp: NODE },
  "gateway.reconcileGateway": { cli: "gateway reconcile", mcp: NODE },

  "files.listFileRoots": { cli: "file roots", mcp: not("alloco_unit_get lists the mounts.") },
  "files.listFiles": { cli: "file list", mcp: "alloco_files_list" },
  "files.readFile": { cli: "file read", mcp: "alloco_files_read" },
  "files.downloadFile": { cli: "file download", mcp: BINARY },
  "files.searchFile": { cli: "file search", mcp: "alloco_files_search" },
  "files.previewFile": { cli: PREVIEW, mcp: PREVIEW },
  "files.writeFile": { cli: "file write", mcp: "alloco_files_write" },
  "files.makeDirectory": { cli: "file mkdir", mcp: "alloco_files_edit" },
  "files.renameFile": { cli: "file rename", mcp: "alloco_files_edit" },
  "files.deleteFile": { cli: "file delete", mcp: "alloco_files_edit" },
  "files.extractArchive": { cli: "file extract", mcp: "alloco_files_edit" },
  "files.compressArchive": { cli: "file compress", mcp: "alloco_files_edit" },
  "files.createUpload": { cli: "file upload", mcp: BINARY },
  "files.appendUploadChunk": { cli: "file upload", mcp: BINARY },
  "files.completeUpload": { cli: "file upload", mcp: BINARY },
  "files.abortUpload": { cli: "file upload", mcp: BINARY },

  "backups.listBackupPolicies": { cli: "backup policy list", mcp: SETTINGS },
  "backups.createBackupPolicy": { cli: "backup policy create", mcp: SETTINGS },
  "backups.updateBackupPolicy": { cli: "backup policy update", mcp: SETTINGS },
  "backups.deleteBackupPolicy": { cli: "backup policy delete", mcp: SETTINGS },
  "backups.listBackups": { cli: "backup list", mcp: "alloco_backups_list" },
  "backups.getBackup": { cli: "backup get", mcp: "alloco_backups_list" },
  "backups.deleteBackup": { cli: "backup delete", mcp: "alloco_backup_delete" },
  "backups.backUpVolume": { cli: "backup create", mcp: "alloco_backup_create" },
  "backups.downloadBackup": { cli: "backup download", mcp: BINARY },
  "backups.restoreBackup": { cli: "backup restore", mcp: "alloco_backup_restore" },
  "backups.uploadVolumeArchive": { cli: "volume import", mcp: BINARY },

  "builds.listBuilds": { cli: "build list", mcp: "alloco_builds_list" },
  "builds.createBuild": { cli: "build create", mcp: "alloco_build_create" },
  "builds.getBuild": { cli: "build get", mcp: "alloco_build_get" },
  "builds.readBuildLog": { cli: "build log", mcp: "alloco_build_log" },
  "builds.cancelBuild": { cli: "build cancel", mcp: "alloco_build_cancel" },

  "system.listPeople": { cli: "people list", mcp: "alloco_people_list" },
  "system.createPerson": { cli: "people create", mcp: ACCOUNTS },
  "system.updatePerson": { cli: "people update", mcp: ACCOUNTS },
  "system.resetPassword": { cli: "people reset-password", mcp: ACCOUNTS },
  "system.viewAsPerson": { cli: VIEWING, mcp: VIEWING },
  "system.revokePersonSessions": { cli: "people revoke-sessions", mcp: ACCOUNTS },
  "system.getSystem": { cli: "system status", mcp: NODE },
  "system.getSystemUpdate": { cli: "system update status", mcp: NODE },
  "system.checkSystemUpdate": { cli: "system update check", mcp: NODE },
  "system.startSystemUpdate": { cli: "system update start", mcp: NODE },
  "system.restartSystem": { cli: "system restart", mcp: "alloco_system_restart" },
  "system.getNodeSettings": { cli: "system settings get", mcp: "alloco_system_settings_get" },
  "system.updateNodeSettings": { cli: "system settings set", mcp: "alloco_system_settings_set" },
  "system.readSystemLogs": { cli: "system logs", mcp: NODE },
  "system.getBuildSettings": { cli: "build settings get", mcp: "alloco_system_builds_get" },
  "system.updateBuildSettings": { cli: "build settings set", mcp: "alloco_system_builds_set" },
  "system.clearBuildCache": {
    cli: "build clear-cache",
    mcp: "alloco_system_builds_clear_cache",
  },
  "system.getStartSettings": { cli: "system starts get", mcp: "alloco_system_starts_get" },
  "system.updateStartSettings": { cli: "system starts set", mcp: "alloco_system_starts_set" },
  "system.getDockerHubCredential": { cli: "system docker-hub get", mcp: NODE },
  "system.updateDockerHubCredential": { cli: "system docker-hub set", mcp: NODE },
  "system.listSystemBackups": {
    cli: "system backups list",
    mcp: "alloco_system_backups_get",
  },
  "system.createSystemBackup": { cli: "system backups create", mcp: NODE },
  "system.deleteSystemBackup": { cli: "system backups delete", mcp: NODE },
  "system.getOffsiteBackups": {
    cli: "system backups offsite status",
    mcp: "alloco_system_backups_get",
  },
  "system.listOffsiteBackups": { cli: "system backups offsite list", mcp: NODE },
  "system.testOffsiteBackups": {
    cli: "system backups offsite test",
    mcp: "alloco_system_backups_test",
  },
  "system.getMasterKey": { cli: "system master-key status", mcp: "alloco_system_backups_get" },
  "system.exportMasterKey": { cli: "system master-key export", mcp: MASTER_KEY },
  "system.confirmMasterKey": { cli: "system master-key verify", mcp: MASTER_KEY },
};

const endpoints = () => {
  const found: Array<string> = [];
  HttpApi.reflect(Api, {
    onGroup: () => undefined,
    onEndpoint: ({ group, endpoint }) => {
      found.push(`${group.identifier}.${endpoint.identifier}`);
    },
  });
  return found;
};

/** Groups that also run on their own, which the command tree does not tell apart. */
const RUNNABLE_GROUPS = ["health"];

const leaves = (parent: Command.Command.Any, prefix: string): ReadonlyArray<string> => {
  const children: ReadonlyArray<Command.Command.Any> = Arr.flatMap(
    parent.subcommands,
    (group) => group.commands,
  );
  return Arr.flatMap(children, (child) => {
    const path = `${prefix}${child.name}`;
    return child.subcommands.length === 0 ? [path] : leaves(child, `${path} `);
  });
};

/** The entries whose `surface` names something `known` lacks. */
const unknown = (surface: "cli" | "mcp", known: ReadonlyArray<string>) =>
  Arr.flatMap(Record.toEntries(PARITY), ([endpoint, entry]) => {
    const named = entry[surface];
    return Predicate.isString(named) && !known.includes(named) ? [`${endpoint}: ${named}`] : [];
  });

describe("CLI and MCP parity with /v1", () => {
  it("classifies every endpoint, and nothing else", () => {
    assert.deepStrictEqual(Object.keys(PARITY).toSorted(), endpoints().toSorted());
  });

  it("names only commands that exist", () => {
    assert.deepStrictEqual(unknown("cli", [...leaves(command, ""), ...RUNNABLE_GROUPS]), []);
  });

  it("names only tools that exist", () => {
    assert.deepStrictEqual(unknown("mcp", Object.keys(tools.tools)), []);
  });
});
