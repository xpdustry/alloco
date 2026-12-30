import { TokenExtension } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";

import { group } from "./ApiCalls.ts";
import { check, login, logout } from "./AuthCommands.ts";
import { buildLog } from "./BuildLog.ts";
import { usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Settings from "./CliSettings.ts";
import { call } from "./EndpointCommand.ts";
import * as Input from "./FileInput.ts";
import { newPassword } from "./PasswordPrompt.ts";
import * as Recipes from "./RecipeCommands.ts";
import * as System from "./SystemCommands.ts";
import * as Tokens from "./TokenCommands.ts";
import * as Transfers from "./Transfers.ts";
import { exec, logs } from "./UnitCommands.ts";
import * as UnitWaits from "./UnitWaits.ts";
import * as Variables from "./VariableCommands.ts";

/** `NAME=VALUE`, split at the first `=`. The refusal does not repeat it: it may be a secret. */
const pair = (flag: string, given: string) => {
  const [, name, value] = /^([^=]+)=(.*)$/su.exec(given) ?? [];
  return name === undefined || value === undefined
    ? usage(`--${flag}: expected NAME=VALUE`)
    : Effect.succeed([name, value] as const);
};

const shareGroup = (text: string) =>
  Effect.map(pair("share-group", text), ([name, gid]) => ({ name, gid: Number(gid) }));

/** A scalar of a config file: a number, `true` or `false` as such, all else as text. */
const patchEntry = (text: string) =>
  Effect.map(pair("entry", text), ([key, value]) => {
    if (value === "true" || value === "false") return { key, value: value === "true" };
    return { key, value: /^-?\d+(?:\.\d+)?$/u.test(value) ? Number(value) : value };
  });

const route = (text: string) =>
  Effect.map(pair("route", text), ([path, port]) => ({
    path,
    portId: port.replace(/:strip$/u, ""),
    stripPrefix: port.endsWith(":strip"),
  }));

const buildArg = (text: string) =>
  Effect.map(pair("arg", text), ([name, value]) => [name, { value }] as const);

/** `NAME` reads `$NAME` and `NAME=@FILE` reads a file: a secret never goes on the command line. */
const secretArg = Effect.fn("Commands.secretArg")(function* (text: string) {
  const [, name, file] = /^([A-Za-z_]\w*)(?:=@(.+))?$/u.exec(text) ?? [];
  if (name === undefined) return yield* usage("--secret-arg: expected NAME or NAME=@FILE");
  const value = yield* file === undefined
    ? Input.secretVariable("secret-arg", name)
    : Input.secretFile("secret-arg", file);
  return [name, { value, secret: true }] as const;
});

const scopeOf = (id: string) => {
  const kinds = { org: "org", prj: "project", unt: "unit" };
  const scope = `${String(Render.at(kinds, id.slice(0, id.indexOf("_"))))}:${id}`;
  return TokenExtension.isScope(scope)
    ? Effect.succeed(scope)
    : usage("--also: expected the ID of an organisation, a project or a server");
};

const programLines = (list: string, text: string, prefix: string) => (answer: unknown) => {
  const entries = Render.at(answer, list);
  return Array.isArray(entries)
    ? Arr.map(entries, (entry) =>
        Render.program(`${String(Render.at(entry, prefix))} ${String(Render.at(entry, text))}`),
      )
    : [];
};

const health = call("health", "Say whether the node answers", "health.live").pipe(
  Command.withSubcommands([
    call("ready", "Say whether the node is ready to serve", "health.ready"),
    call("status", "Show the engine, the gateway and the free capacity", "health.nodeStatus"),
    call("node", "Show every health check of the node", "catalog.getNodeHealth", {
      columns: "id status title found",
    }),
    call("recheck", "Run every health check again", "runtime.recheckNodeHealth", {
      columns: "id status title found",
    }),
  ]),
);

const auth = group("auth", "Sign in and manage your sessions", [
  login,
  logout,
  call("whoami", "Show who the CLI is signed in as", "auth.me"),
  group("sessions", "Manage your sessions", [
    call("list", "List your sessions", "auth.listSessions", {
      columns: "id current lastSeenAt expiresAt ip",
    }),
    call("revoke", "End one of your sessions", "auth.revokeSession", { args: "session" }),
  ]),
]);

const ORG = { args: "org", current: "access.getOrganisation" } as const;

const org = group("org", "Manage organisations, their budgets and what they may run", [
  call("list", "List organisations", "access.listOrganisations", {
    columns: "org=id name cpu=budget.cpuMillis memory=budget.memoryMiB disk=budget.diskMiB",
  }),
  call("get", "Show an organisation", "access.getOrganisation", { args: "org" }),
  call("create", "Create an organisation with a budget", "access.createOrganisation"),
  call("rename", "Rename an organisation", "access.updateOrganisation", {
    ...ORG,
    args: "org name",
  }),
  call("delete", "Delete an empty organisation", "access.deleteOrganisation", { args: "org" }),
  call("budget", "Change an organisation's budget", "access.setBudget", {
    ...ORG,
    within: "budget",
  }),
  call("usage", "Show what an organisation holds of its budget", "runtime.getOrganisationUsage", {
    args: "org",
  }),
  call("recipe-policy", "Change what servers may run", "access.setRecipePolicy", {
    ...ORG,
    within: "recipePolicy",
  }),
  group("port-range", "Manage the public ports an organisation may publish", [
    call("add", "Add a range of ports", "access.addPortRange"),
    call("release", "Take a range back", "access.releasePortRange", { args: "range" }),
  ]),
  group("domain-verification", "Manage how an organisation proves its domains", [
    call("show", "Show approved domains and proven zones", "gateway.getOrgDomainVerification", {
      args: "org",
    }),
    call("revoke-zone", "Forget a proven zone", "gateway.revokeProvenZone", { args: "zone" }),
  ]),
  group("approved-domains", "Manage the domains an organisation need not prove", [
    call("set", "Replace the approved domains", "gateway.setOrgDomainVerification", {
      args: "org domain",
      current: "gateway.getOrgDomainVerification",
    }),
  ]),
]);

const ROLES = { org: "access.listRoles", node: "access.listNodeRoles" } as const;

const role = group("role", "Manage roles of an organisation, or of the node with --node", [
  call("list", "List roles", ROLES, { columns: "role=id name permissions" }),
  call("create", "Create a role", { org: "access.createRole", node: "access.createNodeRole" }),
  call(
    "duplicate",
    "Copy a role under another name",
    { org: "access.duplicateRole", node: "access.duplicateNodeRole" },
    { args: "role" },
  ),
  call(
    "update",
    "Rename a role, or replace its permissions",
    { org: "access.updateRole", node: "access.updateNodeRole" },
    { args: "role", current: ROLES },
  ),
  call(
    "delete",
    "Delete a role",
    { org: "access.deleteRole", node: "access.deleteNodeRole" },
    { args: "role" },
  ),
]);

const member = group("member", "Manage who holds which role, and where", [
  call("list", "List the members of a place", "access.listMemberships", {
    columns: "membership=id person=person.username personId=person.id role=roleId scope",
  }),
  call("grant", "Give a person a role", "access.grantMembership", { args: "person role" }),
  call("update", "Change a member's role or place", "access.updateMembership", {
    args: "membership",
  }),
  call("remove", "Remove a member", "access.removeMembership", { args: "membership" }),
]);

const invite = group("invite", "Invite people with a one-time code", [
  call(
    "list",
    "List invites",
    { org: "access.listInvites", node: "access.listNodeInvites" },
    { columns: "invite=id role=roleId scope state expiresAt" },
  ),
  call("create", "Create an invite. Its code is shown once", "access.createInvite", {
    args: "role",
    readers: { also: scopeOf },
  }),
  call("withdraw", "Withdraw a pending invite", "access.withdrawInvite", { args: "invite" }),
  call(
    "remove",
    "Remove an ended invite from the list",
    { org: "access.removeInvite", node: "access.removeNodeInvite" },
    { args: "invite" },
  ),
  call("clear", "Remove every ended invite", {
    org: "access.clearInvites",
    node: "access.clearNodeInvites",
  }),
  call("preview", "Show what an invite offers", "auth.previewInvite"),
  call("accept", "Accept an invite", "auth.acceptInvite"),
]);

const share = group("share", "Share a server with another organisation", [
  call("list", "List shares given and received", "access.listShares"),
  call("create", "Share a server", "access.createShare"),
  call("revoke", "End a share", "access.revokeShare", { args: "share" }),
]);

const project = group("project", "Manage projects", [
  System.projects,
  call("get", "Show a project", "catalog.getProject", { args: "project" }),
  call("create", "Create a project with its own network", "catalog.createProject"),
  call("rename", "Rename a project", "catalog.updateProject", {
    args: "project name",
    only: "project name revision",
    current: "catalog.getProject",
  }),
  call("delete", "Delete an empty project", "catalog.deleteProject", { args: "project" }),
]);

const unit = group("unit", "Manage servers", [
  call("list", "List the servers of a project", "catalog.listUnits", {
    columns:
      "unit=id name kind state=observedState ready=runtime.ready cpu=limits.cpuMillis memory=limits.memoryMiB",
  }),
  call("get", "Show a server", "catalog.getUnit", { args: "unit" }),
  call("create", "Create a server from a JSON file (- for stdin)", "catalog.createUnit", {
    only: "project",
    file: "unit.json",
    reread: "catalog.getUnit",
  }),
  call(
    "edit",
    "Change a server, by flags or a JSON file. Restart it to apply process changes",
    "catalog.updateUnit",
    {
      args: "unit",
      only: "unit cpu memory image build revision",
      file: "edit.json?",
      current: "catalog.getUnit",
      reread: "catalog.getUnit",
      restarts: true,
    },
  ),
  call("rename", "Rename a server", "catalog.updateUnit", {
    args: "unit name",
    only: "unit name revision",
    current: "catalog.getUnit",
  }),
  call("delete", "Delete a server. Its volumes stay", "catalog.deleteUnit", { args: "unit" }),
  call("recipe-draft", "Draft a recipe from a server", "catalog.draftUnitRecipe", {
    args: "unit",
    lines: Recipes.draftLines,
  }),
  call("install", "Install the server's recipe", "runtime.runInstall", { args: "unit" }),
  call("update", "Back up, then run the recipe's update", "runtime.runUpdate", { args: "unit" }),
  call("reinstall", "Back up, wipe and install again", "runtime.runReinstall", { args: "unit" }),
  call("source", "Show where a server's image comes from", "runtime.getUnitSource", {
    args: "unit",
  }),
  call(
    "deploy",
    "Deploy the latest version of a server's source, or another one, and wait until it is ready",
    "runtime.deployUnit",
    { args: "unit", wait: UnitWaits.deploy },
  ),
  call("start", "Start a server and wait until it is ready", "runtime.startUnit", {
    args: "unit",
    wait: UnitWaits.power("start"),
  }),
  call("stop", "Stop a server and wait until it has stopped", "runtime.stopUnit", {
    args: "unit",
    wait: UnitWaits.power("stop"),
  }),
  call("restart", "Restart a server and wait until it is ready", "runtime.restartUnit", {
    args: "unit",
    wait: UnitWaits.power("restart"),
  }),
  call("cancel-wait", "Stop waiting for dependencies", "runtime.cancelUnitWait", { args: "unit" }),
  group("console", "Read and write a server's console", [
    call("send", "Send a line to a server's console", "console.sendConsoleCommand", {
      args: "unit command...",
    }),
    call("output", "Read a server's console", "console.readConsoleOutput", {
      args: "unit",
      lines: programLines("lines", "text", "seq"),
    }),
  ]),
  exec,
  logs,
  call("access-log", "List the HTTP requests a server got, newest first", "gateway.readAccessLog", {
    args: "unit",
    columns: "at status method host uri durationMs",
  }),
  call("runs", "List a server's runs, newest first", "runtime.listUnitRuns", {
    args: "unit",
    columns: "run=id startedAt exitedAt cause exitCode hasLogs",
  }),
  call("metrics", "Show what a server uses", "runtime.getUnitMetrics", { args: "unit" }),
]);

const VOLUME = { args: "volume", current: "storage.getVolume" } as const;

const volume = group("volume", "Manage volumes", [
  call("list", "List the volumes of a project", "storage.listVolumes", {
    columns: "volume=id name cap=capBytes policy=backupPolicyId mounters",
  }),
  call("get", "Show a volume", "storage.getVolume", { args: "volume" }),
  call("create", "Create a volume", "storage.createVolume"),
  call("cap", "Change a volume's size limit", "storage.updateVolumeCap", {
    ...VOLUME,
    args: "volume cap",
  }),
  call("usage", "Show what a volume holds", "storage.getVolumeUsage", { args: "volume" }),
  System.acceptFiles,
  call("delete", "Delete an unmounted volume", "storage.deleteVolume", { args: "volume" }),
  call("backup-policy", "Choose how a volume is backed up", "storage.setVolumeBackupPolicy", {
    ...VOLUME,
    args: "volume policy",
  }),
  Transfers.volumeExport,
  Transfers.volumeImport,
]);

const file = group("file", "Read and change files in a server's volumes", [
  call("roots", "List the mounts every path lies below", "files.listFileRoots", {
    args: "unit",
    columns: "target volume=volumeName volumeId readOnly",
  }),
  call("list", "List a directory", "files.listFiles", {
    args: "unit path",
    columns: "type size mode modifiedAt name managed",
  }),
  Transfers.fileRead,
  Transfers.fileDownload,
  call("search", "Find text in a file", "files.searchFile", {
    args: "unit path query",
    columns: "line offset text",
  }),
  Transfers.fileWrite,
  Transfers.fileUpload,
  call("mkdir", "Create a directory", "files.makeDirectory", { args: "unit path" }),
  call("delete", "Delete a file or directory", "files.deleteFile", { args: "unit path" }),
  call("rename", "Move a file or directory", "files.renameFile", { args: "unit from to" }),
  call("extract", "Extract an archive into a directory", "files.extractArchive", {
    args: "unit archive into",
    defaults: { replace: false },
  }),
  call("compress", "Create an archive from files", "files.compressArchive", {
    args: "unit archive sources",
    defaults: { replace: false },
  }),
]);

const FILES = "storage.listManagedFiles" as const;

const managedFile = group("managed-file", "Manage files alloco writes before every start", [
  call("list", "List a server's managed files", FILES, {
    columns: "file=id target bytes executable revision",
  }),
  call("show", "Print a managed file", FILES, { pick: "file", text: "content" }),
  call("create", "Create one from a local file (- for stdin)", "storage.createManagedFile", {
    args: "target content",
    readers: { content: Input.text },
    restarts: true,
  }),
  call("edit", "Replace one from a local file (- for stdin)", "storage.updateManagedFile", {
    args: "file content?",
    readers: { content: Input.text },
    current: FILES,
    restarts: true,
  }),
  call("delete", "Delete a managed file", "storage.deleteManagedFile", {
    args: "file",
    current: FILES,
    restarts: true,
  }),
]);

const PATCHES = {
  args: "target",
  current: "storage.listKeyPatches",
  restarts: true,
} as const;

const keyPatch = group("key-patch", "Manage keys alloco sets in a config file before every start", [
  call("list", "List a server's key patches", "storage.listKeyPatches"),
  call("set", "Set the keys of one file", "storage.setKeyPatch", {
    ...PATCHES,
    readers: { entry: patchEntry },
  }),
  call("delete", "Stop setting keys in a file", "storage.deleteKeyPatch", PATCHES),
]);

const backup = group("backup", "Back up and restore volumes", [
  call("list", "List the backups of a project", "backups.listBackups", {
    columns: "backup=id kind state volume=volume.name sizeBytes createdAt expiresAt",
  }),
  call("get", "Show a backup", "backups.getBackup", { args: "backup" }),
  call("create", "Back up a volume", "backups.backUpVolume", { args: "volume" }),
  call("restore", "Restore a backup, after a safety backup", "backups.restoreBackup", {
    args: "backup",
  }),
  Transfers.backupDownload,
  call("delete", "Delete a backup", "backups.deleteBackup", { args: "backup" }),
  group("policy", "Manage when backups are taken and kept", [
    call("list", "List backup policies", "backups.listBackupPolicies", {
      columns: "policy=id name tiers destination revision",
    }),
    call("create", "Create a backup policy", "backups.createBackupPolicy"),
    call("update", "Change a backup policy", "backups.updateBackupPolicy", {
      args: "policy",
      current: "backups.listBackupPolicies",
    }),
    call("delete", "Delete a backup policy", "backups.deleteBackupPolicy", { args: "policy" }),
  ]),
]);

const variable = group("variable", "Manage the variables of a project or a server", [
  call(
    "list",
    "List variables. A secret's value is never shown",
    { project: "catalog.listProjectVariables", unit: "catalog.listUnitVariables" },
    { columns: "key kind value revision unmasked" },
  ),
  Variables.set,
  Variables.remove,
  call(
    "reveal",
    "Print the value of a secret",
    { project: "catalog.revealProjectSecret", unit: "catalog.revealUnitSecret" },
    { args: "key", text: "value" },
  ),
]);

const port = group("port", "Manage a server's ports", [
  call("list", "List a server's ports", "catalog.listPorts", {
    columns: "port=id containerPort protocol http hostPort",
  }),
  call("add", "Add a port", "catalog.addPort", {
    args: "container-port",
    defaults: { protocol: "tcp" },
    restarts: true,
  }),
  call("edit", "Publish a port, or stop with none", "catalog.updatePort", {
    args: "port",
    restarts: true,
  }),
  call("remove", "Remove a port", "catalog.removePort", { args: "port", restarts: true }),
]);

const REDIRECT = {
  names: { to: "redirect", status: "redirect-status" },
  defaults: { "redirect-status": 308, "preserve-path": true },
};

const domain = group("domain", "Manage a server's domains", [
  call("list", "List a server's domains", "gateway.listDomains", {
    columns: "domain=id hostname kind primary acmeState verified=verification.verifiedAt",
  }),
  call("show", "Show a domain and the DNS records it needs", "gateway.listDomains", {
    pick: "domain",
  }),
  call("claim", "Give a server a domain", "gateway.claimDomain", {
    args: "hostname",
    ...REDIRECT,
    readers: { route },
  }),
  call("update", "Change a domain", "gateway.updateDomain", {
    args: "domain",
    ...REDIRECT,
    readers: { route },
  }),
  call("retry", "Try a domain's DNS and certificate again", "gateway.retryDomain", {
    args: "domain",
  }),
  call("verify", "Check a domain's verification record now", "gateway.verifyDomain", {
    args: "domain",
  }),
  call("release", "Remove a domain", "gateway.releaseDomain", { args: "domain" }),
]);

const gateway = group("gateway", "Manage the node's gateway", [
  call("status", "Show the gateway", "gateway.getGateway"),
  call("reconcile", "Apply the gateway's configuration again", "gateway.reconcileGateway"),
  call("panel-hostname", "Serve the panel on a hostname", "gateway.setPanelHostname", {
    args: "hostname",
  }),
  group("domain-settings", "Manage how domains are checked", [
    call("get", "Show the DNS resolvers", "gateway.getDomainSettings"),
    call("set", "Replace the DNS resolvers", "gateway.updateDomainSettings", {
      current: "gateway.getDomainSettings",
    }),
  ]),
]);

const integration = group("integration", "Manage DNS, Git, S3, registry and Discord accounts", [
  call("list", "List integrations", "gateway.listIntegrations", {
    columns: "integration=id kind name address hasCredential revision",
  }),
  call("create", "Add an integration", "gateway.createIntegration"),
  call("update", "Change an integration", "gateway.updateIntegration", {
    args: "integration",
    current: "gateway.listIntegrations",
  }),
  call("test", "Send a test message", "gateway.testIntegration", { args: "integration" }),
  call("delete", "Delete an integration", "gateway.deleteIntegration", { args: "integration" }),
]);

const people = group("people", "Manage the node's accounts", [
  call("list", "List accounts", "system.listPeople", {
    columns: "person=id username role=nodeMembership.roleId disabled sessions=activeSessionCount",
  }),
  call("create", "Create an account", "system.createPerson", { ask: newPassword }),
  call("update", "Disable an account, or enable it again", "system.updatePerson", {
    args: "person",
  }),
  call("reset-password", "Set a new password", "system.resetPassword", {
    args: "person",
    ask: newPassword,
  }),
  call("revoke-sessions", "Sign a person out everywhere", "system.revokePersonSessions", {
    args: "person",
  }),
]);

const S3 = "endpoint region bucket prefix access-key-id secret-access-key revision";

const system = group("system", "Manage the node", [
  call("status", "Show the node's version, containers and gateway", "system.getSystem"),
  call("node", "Show the node's name and addresses", "catalog.getNode"),
  group("settings", "Manage the node's settings", [
    call("get", "Show the settings", "system.getNodeSettings"),
    call("set", "Change the settings", "system.updateNodeSettings", {
      only: "log-level keep-system-backups node-name otlp-endpoint otlp-headers gateway-cpu gateway-memory revision",
      current: "system.getNodeSettings",
      restarts: true,
    }),
  ]),
  group("crowdsec", "Refuse the visitors that CrowdSec bans", [
    call(
      "set",
      "Choose CrowdSec's address, key and what it guards; --url none turns it off",
      "system.updateNodeSettings",
      {
        only: "url key guard-panel appsec-url revision",
        current: "system.getNodeSettings",
      },
    ),
  ]),
  call("restart", "Restart alloco. Servers keep running", "system.restartSystem"),
  call("logs", "Print alloco's own log, newest last", "system.readSystemLogs", {
    lines: programLines("entries", "message", "timestamp"),
  }),
  group("starts", "Manage how many servers start at once", [
    call("get", "Show the start settings", "system.getStartSettings"),
    call("set", "Change the start settings", "system.updateStartSettings", {
      current: "system.getStartSettings",
    }),
  ]),
  group("docker-hub", "Manage the Docker Hub login images are pulled with", [
    call("get", "Show the login", "system.getDockerHubCredential"),
    call(
      "set",
      "Change the login; --username none removes it",
      "system.updateDockerHubCredential",
      {
        names: { credential: "token" },
        current: "system.getDockerHubCredential",
      },
    ),
  ]),
  group("backups", "Manage backups of alloco's database", [
    call("list", "List system backups", "system.listSystemBackups", {
      columns: "backup=id kind createdAt sizeBytes",
    }),
    call("create", "Back up the database", "system.createSystemBackup"),
    call("delete", "Delete a system backup", "system.deleteSystemBackup", { args: "backup" }),
    group("offsite", "Manage the copies kept in S3", [
      call("status", "Show where copies go and the newest", "system.getOffsiteBackups"),
      call("list", "List the copies", "system.listOffsiteBackups", {
        columns: "backup=id kind createdAt sizeBytes",
      }),
      call("set", "Choose the bucket; --endpoint none stops", "system.updateNodeSettings", {
        only: S3,
        current: "system.getNodeSettings",
        defaults: { prefix: "" },
      }),
      call("test", "Write to the bucket and read back", "system.testOffsiteBackups"),
    ]),
  ]),
  group("master-key", "Keep a copy of the key that decrypts every secret", [
    call("status", "Show the key's fingerprint, never the key", "system.getMasterKey"),
    System.exportKey,
    System.verifyKey,
  ]),
  group("update", "Update alloco", [
    call("status", "Show the running and the available version", "system.getSystemUpdate"),
    call("check", "Look for a new version", "system.checkSystemUpdate"),
  ]),
]);

const build = group("build", "Build images from Git repositories", [
  call("list", "List the builds of a project", "builds.listBuilds", {
    columns: "build=id state ref commit repository imageAvailable createdAt",
  }),
  call("get", "Show a build", "builds.getBuild", { args: "build" }),
  call("create", "Build an image and wait until it is stored", "builds.createBuild", {
    readers: { arg: buildArg, "secret-arg": secretArg },
  }),
  buildLog,
  call("cancel", "Stop a build", "builds.cancelBuild", { args: "build", until: "stopped" }),
  call("clear-cache", "Delete the build cache", "system.clearBuildCache"),
  group("settings", "Manage what a build may use", [
    call("get", "Show the limits", "system.getBuildSettings"),
    call("set", "Change the limits", "system.updateBuildSettings", {
      current: "system.getBuildSettings",
    }),
  ]),
]);

const operation = group("operation", "Follow what the node is doing", [
  call("list", "List operations, newest first", "operations.listOperations", {
    columns: "operation=id kind state scope createdAt error",
  }),
  call("get", "Show an operation", "operations.getOperation", { args: "operation" }),
  System.operationWait,
  call("log", "Print what an operation's steps wrote", "operations.readOperationLog", {
    args: "operation",
    lines: programLines("entries", "output", "tag"),
  }),
  call("recover", "Retry or abandon a stuck operation", "operations.recoverOperation", {
    args: "operation decision",
    until: "stopped",
  }),
  call("cancel", "Cancel an operation", "operations.cancelOperation", {
    args: "operation",
    until: "stopped",
  }),
]);

const alert = group("alert", "Read and answer alerts", [
  call("list", "List open alerts, or resolved ones", "alerts.listAlerts", {
    columns: "alert=id severity kind scope summary lastRaisedAt acknowledgedBy",
    defaults: { state: "open" },
  }),
  call("notifications", "Show what needs a look", "alerts.getNotifications"),
  call("acknowledge", "Say you have seen an alert", "alerts.acknowledgeAlert", { args: "alert" }),
  call("resolve", "Close an alert", "alerts.resolveAlert", { args: "alert" }),
]);

const history = group("history", "Read who changed what", [
  call("list", "List changes, newest first", "history.listHistory", {
    columns: "at who=actorName.name verb detail operationId",
  }),
]);

const GRANTS = { grant: Tokens.grant, "expires-at": Tokens.expiry };

const token = group("token", "Manage agent tokens", [
  call("list", "List your tokens", "access.listTokens", {
    columns: "token=id name grants followsOwner expiresAt lastUsedAt",
  }),
  call("show", "Show a token", "access.listTokens", { pick: "token" }),
  call("mint", "Create a token. Its secret is shown once", "access.mintToken", {
    readers: GRANTS,
    defaults: { grant: [] },
  }),
  call("update", "Change a token's name, grants or end", "access.updateToken", {
    args: "token",
    readers: GRANTS,
  }),
  call("revoke", "Revoke a token and those it created", "access.revokeToken", { args: "token" }),
  Tokens.extendUrl,
]);

const recipe = <const Extras extends ReadonlyArray<Command.Command.Any>>(extras: Extras) =>
  group("recipe", "Manage recipes", [
    call("list", "List recipes", "catalog.listRecipes", {
      columns: "recipe=id slug name revision=latestRevision.number builtIn",
    }),
    call("get", "Show a recipe", "catalog.getRecipe", { args: "recipe" }),
    call("yaml", "Print a recipe's latest YAML", "catalog.getRecipe", {
      args: "recipe",
      text: "recipe.latestRevision.yaml",
    }),
    call("revision", "Print the YAML of one revision", "catalog.getRecipeRevision", {
      args: "recipe revision",
      text: "revision.yaml",
    }),
    call("revisions", "List a recipe's revisions", "catalog.listRecipeRevisions", {
      args: "recipe",
      columns: "revision=id number createdAt",
    }),
    Recipes.check,
    call("create", "Create a recipe from YAML (- for stdin)", "catalog.createRecipe", {
      args: "yaml",
      readers: { yaml: Input.text, "share-group": shareGroup },
    }),
    call("update", "Change a recipe", "catalog.updateRecipe", {
      args: "recipe yaml?",
      readers: { yaml: Input.text, "share-group": shareGroup },
      current: "catalog.getRecipe",
    }),
    call("delete", "Delete a recipe no server uses", "catalog.deleteRecipe", { args: "recipe" }),
    ...extras,
  ]);

const ABOUT = `Manage an alloco node. What a command acts on is an argument (unit get UNIT); where it acts is a
flag (port list --unit UNIT). Start with alloco overview.

Commands wait for what they start. --no-wait returns at once, and --timeout 5m bounds the wait
without stopping the work. Exit codes: 0 success, 1 error, 2 invalid input, 3 denied, 4 not found,
5 conflict, 7 failed on the node, 8 outcome unknown, 130 interrupted.`;

/** `recipeExtras` join the `recipe` group, such as the local `recipe test`. */
export const root = <
  const Others extends ReadonlyArray<Command.Command.Any>,
  const RecipeExtras extends ReadonlyArray<Command.Command.Any> = readonly [],
>(
  others: Others,
  recipeExtras?: RecipeExtras,
) =>
  group("alloco", ABOUT, [
    System.overview,
    health,
    auth,
    org,
    member,
    role,
    invite,
    share,
    project,
    unit,
    volume,
    file,
    managedFile,
    keyPatch,
    backup,
    variable,
    port,
    domain,
    gateway,
    integration,
    people,
    system,
    build,
    operation,
    alert,
    history,
    token,
    check,
    recipe(recipeExtras ?? []),
    ...others,
  ]).pipe(Command.withGlobalFlags(Settings.all));
