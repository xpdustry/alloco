import {
  Access,
  Api,
  Backups,
  Catalog,
  Files,
  Gateway,
  Ids as ContractIds,
  IdSuffix,
  Pairings,
  type Principal,
  Runtime,
  System,
} from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import { HttpApi } from "effect/http-api";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import * as Tuple from "effect/Tuple";

import { ADMIN, NOWHERE } from "#access/TestAccess.ts";
import * as TestBuilds from "#builds/TestBuilds.ts";
import * as TestOps from "#ops/TestOps.ts";
import { recipeYaml } from "#recipes/TestRecipes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import { namedIds, operations, UNOWNED } from "./TestContract.ts";
import {
  answers,
  answersProblem,
  answerText,
  asAdmin,
  bodyAs,
  Created,
  encodeJson,
  headerLines,
  inviteBob,
  makeVolume,
  MiB,
  PASSWORD,
  type Request,
  seed,
  type Send,
  signIn,
  withAdmin,
  withSeed,
  mint,
  holding,
} from "./TestHttp.ts";

type IdName =
  | "orgId"
  | "rangeId"
  | "roleId"
  | "nodeRoleId"
  | "membershipId"
  | "inviteId"
  | "tokenId"
  | "shareId"
  | "sessionId"
  | "projectId"
  | "unitId"
  | "portId"
  | "volumeId"
  | "fileId"
  | "operationId"
  | "alertId"
  | "integrationId"
  | "domainId"
  | "uploadId"
  | "policyId"
  | "backupId"
  | "buildId"
  | "personId"
  | "systemBackupId"
  | "recipeId"
  | "revisionId"
  | "runId"
  | "inviteCode"
  | "pairingCode";

/** One of Org A's ids for every name a route or body gives one. */
type Ids = Readonly<Record<IdName, string>>;

/** Codes a person types, not ids: the same in both walks, as no organisation owns one. */
const CODES: ReadonlySet<IdName> = new Set(["inviteCode", "pairingCode"]);

/** The same ids, each one that never existed: its prefix, then all zeros. */
const unseen = (ids: Ids): Ids =>
  Rec.map(ids, (id, name) => (CODES.has(name) ? id : `${Str.split(id, "_")[0] ?? ""}_${NOWHERE}`));

/**
 * Who a refusal is proven against, each holding everything but the operation's grant:
 * - `anonymous`: no credential at all, or a wrong secret for the public routes that take one;
 * - `stranger`: Owner of another organisation, holding nothing in Org A;
 * - `receiver`: Owner of the organisation Org A's server is shared with, which names it and
 *   nothing more;
 * - `member`: holds all of Org A with a role giving no level above the floors;
 * - `owner`: Org A's Owner, holding no role on the node;
 * - `token`: a token of that Owner, granted Owner on Org A.
 */
type Who =
  | "anonymous"
  | "stranger"
  | "receiver"
  | "member"
  | "viewer"
  | "operator"
  | "owner"
  | "token";

/** The caller without the operation's grant, and the refusal they get. */
interface Refusal {
  readonly who: Who;
  readonly status: number;
}

/** How an endpoint is called, naming Org A's resources by `Ids`. */
interface Call {
  /** Appended to the path, for routes whose query or path names more. */
  readonly query?: (ids: Ids) => string;
  readonly request?: (ids: Ids) => Request;
  /** Path params the route names differently from `Ids`. */
  readonly params?: (ids: Ids) => Readonly<Record<string, string>>;
}

/** An endpoint that names Org A's resources: a stranger learns nothing from it. */
interface Probe extends Call {
  /** What the stranger gets, the same for Org A's ids and unseen ones; 404 unless said. */
  readonly status?: number;
  /** The refusals that guard it, one per rule; a member is forbidden unless said. */
  readonly refused?: Refusal | ReadonlyArray<Refusal>;
}

/** An endpoint that names nothing of an organisation, why that holds, and what guards it. */
interface Untenanted extends Call {
  readonly untenanted: string;
  /** `null` only for what answers anyone by design. */
  readonly refused: Refusal | ReadonlyArray<Refusal> | null;
}

const by = (who: Who, status: number): Refusal => ({ who, status });
/** Whoever holds anything in Org A may read it: concealment from strangers is its guard. */
const SEEN = { refused: by("stranger", 404) } as const;
/** A server's own reads: a share names it to its receivers, and shows them nothing of it. */
/** Changing an alert: concealed from whoever cannot read it, refused to whoever only reads it. */
const ALERT_CHANGE = {
  refused: [by("stranger", 404), by("receiver", 404), by("member", 403), by("viewer", 403)],
} as const;
const SERVER_READ = { refused: [by("stranger", 404), by("receiver", 404)] } as const;
/** A project's volumes or backups: whoever sees it gets those they reach, a member none. */
const REACHED = SEEN;
/** Someone else's own: whoever is not its person finds nothing, a member of Org A included. */
const PERSONAL = { refused: by("member", 404) } as const;
/** Holds nothing above the floors: what needs any read beyond them. */
const MEMBER = by("member", 403);
/** Holds Viewer, every view permission: what needs sending commands, power or editing files. */
const WRITER = { refused: by("viewer", 403) } as const;
/** Holds Operator: what needs editing settings, the network, members or anything weightier. */
const ADMINISTERS = { refused: by("operator", 403) } as const;
/** A person's own account: no token acts on it, whatever it holds. */
const HUMAN = by("token", 403);
/** Plaintext goes to whoever may write the secret, a token within its owner's rights included. */
const REVEAL = { refused: by("operator", 403) } as const;
const SIGNED_IN = by("anonymous", 401);
const ADMIN_ONLY = by("owner", 403);

const OWN = { untenanted: "answers about the caller alone", refused: SIGNED_IN } as const;
const MINE = { untenanted: "a person's own, never a token's", refused: HUMAN } as const;
const PUBLIC = { untenanted: "answers before sign-in, naming nothing" } as const;
const NODE = {
  untenanted: "node-wide: the Node or Access category on `node`",
  refused: ADMIN_ONLY,
} as const;
const ANY_NODE = {
  untenanted: "node-wide, for every member of the node",
  refused: SIGNED_IN,
} as const;
const RECIPES = { untenanted: "recipes are the node's catalog, not an organisation's" } as const;
const RECIPE_READ = { ...RECIPES, refused: SIGNED_IN } as const;
const RECIPE_WRITE = { ...RECIPES, refused: ADMIN_ONLY } as const;

const SEES: ReadonlyArray<Access.Permission> = [];

const body = (json: unknown) => (): Request => ({ json });
const bytes = { bytes: new TextEncoder().encode("hi") } satisfies Request;
const path = (at: string) => () => `?path=${encodeURIComponent(at)}`;
/** Rights on `node` are checked before any lookup: a stranger is refused alike. */
const NODE_ADMIN = { status: 403, refused: ADMIN_ONLY } as const;
/** Rights on `node`, on an organisation: a stranger finds nothing, its Owner is refused. */
const ORG_ADMIN = { refused: ADMIN_ONLY } as const;
const RECIPE = { yaml: recipeYaml() };
/** A filter, not a lookup: another organisation's scope lists nothing, as an unseen one does. */
const FILTER = { status: 200, refused: SIGNED_IN } as const;

/**
 * Every endpoint of `Api`, by `group.endpoint`, and the rule that guards it: a new one fails the
 * walk until it is probed for concealment or classified as naming nothing of an organisation, and
 * until the caller its grant keeps out is named with the refusal they get.
 */
const CASES: Readonly<Record<string, Probe | Untenanted>> = {
  "health.live": { ...PUBLIC, refused: null },
  "health.ready": { ...PUBLIC, refused: null },
  "health.nodeStatus": ANY_NODE,
  "auth.startPairing": { ...PUBLIC, request: body({ name: "agent" }), refused: null },
  "auth.claimPairing": {
    ...PUBLIC,
    request: body({ pollKey: "missing" }),
    refused: by("anonymous", 404),
  },
  "auth.previewPairing": { ...MINE, request: body({ code: "BCDF-GHJK" }) },
  "auth.denyPairing": { ...MINE, request: body({ code: "BCDF-GHJK" }) },
  // A live code, so the grants it would give are weighed: a stranger finds no Org A to give.
  "auth.approvePairing": {
    refused: HUMAN,
    request: (ids) => ({
      json: {
        code: ids.pairingCode,
        token: {
          name: "agent",
          grants: [{ scope: `org:${ids.orgId}`, roleId: Access.VIEWER_ROLE_ID }],
          expiresAt: null,
        },
      },
    }),
  },
  // Ends the credential it comes with: a session, or a token revoking itself.
  "auth.logout": OWN,
  "auth.me": OWN,
  "auth.stopViewing": OWN,
  "auth.listPins": MINE,
  "auth.updatePin": {
    request: (ids) => ({
      json: { pin: { unitId: ids.unitId, path: "/data/motd.txt" }, pinned: true },
    }),
    refused: HUMAN,
  },
  "auth.listSessions": OWN,
  "auth.revokeSession": { refused: [PERSONAL.refused, HUMAN] },
  "auth.acceptInvite": {
    untenanted: "an invite code is a secret, not an id",
    request: (ids) => ({ json: { code: ids.inviteCode } }),
    refused: HUMAN,
  },
  "auth.bootstrap": {
    ...PUBLIC,
    request: body({
      token: "wrong",
      username: "eve",
      password: PASSWORD,
      organisationName: "x",
      budget: ADMIN.budget,
    }),
    refused: by("anonymous", 409),
  },
  "auth.login": {
    ...PUBLIC,
    request: body({ username: "carol", password: "wrong password" }),
    refused: by("anonymous", 401),
  },
  "auth.previewInvite": { ...PUBLIC, query: () => "?code=wrong", refused: by("anonymous", 404) },
  "auth.signUp": {
    ...PUBLIC,
    request: body({ code: "wrong", username: "eve", password: PASSWORD }),
    refused: by("anonymous", 404),
  },
  "access.listOrganisations": OWN,
  "access.createOrganisation": {
    ...NODE,
    request: body({ name: "x", budget: ADMIN.budget }),
  },
  "access.getOrganisation": SEEN,
  "access.updateOrganisation": { ...ADMINISTERS, request: body({ name: "x", revision: 1 }) },
  "access.deleteOrganisation": ORG_ADMIN,
  "access.setBudget": { ...ORG_ADMIN, request: body({ ...ADMIN.budget, revision: 1 }) },
  "access.setRecipePolicy": {
    ...ORG_ADMIN,
    request: body({ recipesOnly: false, allowedRecipeIds: null, revision: 1 }),
  },
  "access.addPortRange": { ...ORG_ADMIN, request: body({ fromPort: 31_000, toPort: 31_010 }) },
  "access.releasePortRange": ORG_ADMIN,
  "access.setPortRanges": {
    ...ORG_ADMIN,
    request: body({ ranges: [{ fromPort: 31_000, toPort: 31_010 }], revision: 1 }),
  },
  "access.listRoles": {},
  "access.createRole": { ...ADMINISTERS, request: body({ name: "x", permissions: SEES }) },
  "access.duplicateRole": { ...ADMINISTERS, request: body({ name: "x" }) },
  "access.updateRole": {
    ...ADMINISTERS,
    request: body({ name: "x", permissions: SEES, revision: 1 }),
  },
  "access.deleteRole": ADMINISTERS,
  "access.getRoles": { ...FILTER, query: (ids) => `?homes=${ids.orgId}` },
  "access.listNodeRoles": NODE,
  "access.createNodeRole": { ...NODE, request: body({ name: "x", permissions: SEES }) },
  "access.duplicateNodeRole": {
    ...NODE,
    params: (ids) => ({ roleId: ids.nodeRoleId }),
    request: body({ name: "x" }),
  },
  "access.updateNodeRole": {
    ...NODE,
    params: (ids) => ({ roleId: ids.nodeRoleId }),
    request: body({ name: "x", permissions: SEES, revision: 1 }),
  },
  "access.deleteNodeRole": { ...NODE, params: (ids) => ({ roleId: ids.nodeRoleId }) },
  "access.listMemberships": { query: (ids) => `?scope=org:${ids.orgId}` },
  "access.grantMembership": {
    ...ADMINISTERS,
    request: (ids) => ({
      json: { personId: ids.personId, scope: `org:${ids.orgId}`, roleId: Access.VIEWER_ROLE_ID },
    }),
  },
  "access.updateMembership": { ...ADMINISTERS, request: body({ roleId: Access.OPERATOR_ROLE_ID }) },
  "access.removeMembership": ADMINISTERS,
  "access.listInvites": {},
  "access.listNodeInvites": NODE,
  "access.createInvite": {
    ...ADMINISTERS,
    request: (ids) => ({ json: { scope: `org:${ids.orgId}`, roleId: Access.VIEWER_ROLE_ID } }),
  },
  "access.withdrawInvite": ADMINISTERS,
  "access.removeInvite": ADMINISTERS,
  "access.removeNodeInvite": NODE,
  "access.clearInvites": ADMINISTERS,
  "access.clearNodeInvites": NODE,
  "access.listTokens": MINE,
  "access.mintToken": {
    refused: [MEMBER, HUMAN],
    request: (ids) => ({
      json: {
        name: "x",
        grants: [{ scope: `org:${ids.orgId}`, roleId: Access.VIEWER_ROLE_ID }],
        expiresAt: null,
      },
    }),
  },
  // Another person's token is as missing to a token as to anyone: no token acts on its own either.
  "access.updateToken": {
    ...PERSONAL,
    request: (ids) => ({
      json: { grants: [{ scope: `org:${ids.orgId}`, roleId: Access.VIEWER_ROLE_ID }] },
    }),
  },
  "access.revokeToken": PERSONAL,
  "access.listShares": SEEN,
  "access.createShare": {
    ...ADMINISTERS,
    request: (ids) => ({ json: { scope: `unit:${ids.unitId}`, receivingOrgId: ids.orgId } }),
  },
  "access.revokeShare": ADMINISTERS,
  "access.check": {
    request: (ids) => ({
      json: { checks: [{ action: "project.create", targets: { org: ids.orgId } }] },
    }),
    // Decides without acting: another organisation's ids are denied as unseen ones are.
    ...FILTER,
  },
  "catalog.getFleet": SEEN,
  "catalog.getFleets": { ...FILTER, query: (ids) => `?orgIds=${ids.orgId}` },
  "catalog.listProjects": SEEN,
  "catalog.createProject": { ...ADMINISTERS, request: body({ name: "x" }) },
  "catalog.getProject": SEEN,
  "catalog.updateProject": { ...ADMINISTERS, request: body({ name: "x", revision: 1 }) },
  "catalog.deleteProject": ADMINISTERS,
  "catalog.listUnits": SEEN,
  "catalog.createUnit": { ...ADMINISTERS, request: body({ name: "x", kind: "game" }) },
  "catalog.getUnit": SERVER_READ,
  "catalog.updateUnit": { ...ADMINISTERS, request: body({ name: "x", revision: 1 }) },
  "catalog.deleteUnit": ADMINISTERS,
  "catalog.draftUnitRecipe": SERVER_READ,
  "catalog.listPorts": SERVER_READ,
  "catalog.listProjectPorts": REACHED,
  "catalog.getPorts": { ...FILTER, query: (ids) => `?projectIds=${ids.projectId}` },
  "catalog.addPort": { ...ADMINISTERS, request: body({ containerPort: 81, protocol: "tcp" }) },
  "catalog.updatePort": { ...ADMINISTERS, request: body({ hostPort: null }) },
  "catalog.removePort": ADMINISTERS,
  "catalog.listProjectVariables": {},
  "catalog.editProjectVariables": {
    ...ADMINISTERS,
    request: body({
      edits: [{ op: "set", key: "MOTD", kind: "value", value: "x", revision: null }],
    }),
  },
  "catalog.revealProjectSecret": { ...REVEAL, params: () => ({ key: "SECRET" }) },
  "catalog.listUnitVariables": {},
  "catalog.editUnitVariables": {
    ...ADMINISTERS,
    request: body({
      edits: [{ op: "set", key: "MOTD", kind: "value", value: "x", revision: null }],
    }),
  },
  "catalog.revealUnitSecret": { ...REVEAL, params: () => ({ key: "SECRET" }) },
  // Org A's recipe policy: a stranger finds no such organisation, as for an unseen one.
  "catalog.listRecipes": {
    query: (ids) => `?organisationId=${ids.orgId}`,
    refused: SIGNED_IN,
  },
  "catalog.createRecipe": {
    ...RECIPE_WRITE,
    request: body({ ...RECIPE, slug: "x", name: "x" }),
  },
  "catalog.checkRecipe": { ...RECIPE_WRITE, request: body(RECIPE) },
  "catalog.getRecipe": RECIPE_READ,
  "catalog.listRecipeRevisions": RECIPE_READ,
  "catalog.getRecipeRevision": RECIPE_READ,
  "catalog.updateRecipe": { ...RECIPE_WRITE, request: body({ ...RECIPE, revision: 1 }) },
  "catalog.deleteRecipe": RECIPE_WRITE,
  "catalog.resolveLink": {
    ...SERVER_READ,
    params: (ids) => ({ kind: "unit", code: IdSuffix.linkCodeOf(ids.unitId) }),
  },
  // Hidden reads as missing: whoever may not list the parent gets 404, never 403.
  "catalog.getResourceParent": {
    ...SERVER_READ,
    params: (ids) => ({ resourceId: ids.portId }),
  },
  "catalog.getNode": ANY_NODE,
  "catalog.getNodeHealth": NODE,
  "storage.listVolumes": REACHED,
  "storage.getVolumes": { ...FILTER, query: (ids) => `?projectIds=${ids.projectId}` },
  "storage.createVolume": {
    ...ADMINISTERS,
    request: body({ name: "x", capBytes: MiB, ownerUid: 1000, ownerGid: 1000 }),
  },
  "storage.getVolume": {},
  "storage.previewVolumeFiles": {},
  "storage.acceptVolumeFiles": { ...ADMINISTERS, request: body({ revision: 1 }) },
  "storage.updateVolumeCap": { ...ADMINISTERS, request: body({ capBytes: MiB, revision: 1 }) },
  "storage.deleteVolume": ADMINISTERS,
  "storage.setVolumeBackupPolicy": {
    ...ADMINISTERS,
    request: (ids) => ({ json: { backupPolicyId: ids.policyId, revision: 1 } }),
  },
  "storage.getVolumeUsage": {},
  "storage.getVolumeUsages": { ...FILTER, query: (ids) => `?volumeIds=${ids.volumeId}` },
  "storage.listManagedFiles": {},
  "storage.createManagedFile": { ...ADMINISTERS, request: body({ target: "/x", content: "" }) },
  "storage.previewManagedFile": { request: body({ content: "x" }) },
  "storage.updateManagedFile": { ...ADMINISTERS, request: body({ content: "x", revision: 1 }) },
  "storage.deleteManagedFile": { ...ADMINISTERS, query: () => "?revision=1" },
  "storage.listKeyPatches": {},
  "storage.setKeyPatch": {
    ...ADMINISTERS,
    request: body({
      target: "/data/server.properties",
      format: "properties",
      entries: [],
      revision: 1,
    }),
  },
  "storage.deleteKeyPatch": {
    ...ADMINISTERS,
    query: () => `?target=${encodeURIComponent("/data/server.properties")}&revision=1`,
  },
  "runtime.startUnit": WRITER,
  "runtime.stopUnit": WRITER,
  "runtime.restartUnit": WRITER,
  "runtime.getUnitSource": SERVER_READ,
  "runtime.deployUnit": { ...WRITER, request: body({}) },
  "runtime.cancelUnitWait": WRITER,
  "runtime.runInstall": WRITER,
  "runtime.runUpdate": WRITER,
  "runtime.runReinstall": WRITER,
  "runtime.getUnitMetrics": SERVER_READ,
  "runtime.listUnitRuns": SERVER_READ,
  // The unit is looked up first: a stranger never learns whether the run exists.
  "runtime.readRunLogs": {},
  "runtime.getOrganisationUsage": {},
  "runtime.getOrganisationUsages": { ...FILTER, query: (ids) => `?orgIds=${ids.orgId}` },
  "runtime.recheckNodeHealth": NODE,
  "operations.listOperations": { ...FILTER, query: (ids) => `?scope=unit:${ids.unitId}` },
  "operations.getOperation": SEEN,
  "operations.readOperationLog": {},
  "operations.cancelOperation": WRITER,
  "operations.recoverOperation": { ...WRITER, request: body({ decision: "abandon" }) },
  "history.listHistory": { ...FILTER, query: (ids) => `?scope=unit:${ids.unitId}` },
  "alerts.getNotifications": { ...FILTER, query: (ids) => `?orgId=${ids.orgId}` },
  "alerts.listAlerts": { ...FILTER, query: (ids) => `?scope=unit:${ids.unitId}` },
  "alerts.acknowledgeAlert": ALERT_CHANGE,
  "alerts.resolveAlert": ALERT_CHANGE,
  "console.sendConsoleCommand": { ...WRITER, request: body({ command: "list" }) },
  "console.readConsoleOutput": {},
  // A command reads the unit's secrets: Operator, without console.exec, is refused.
  "console.execInUnit": { ...REVEAL, request: body({ cmd: ["true"] }) },
  "gateway.listIntegrations": SEEN,
  "gateway.getIntegrations": { ...FILTER, query: (ids) => `?orgIds=${ids.orgId}` },
  "gateway.createIntegration": {
    ...ADMINISTERS,
    request: body({ name: "x", kind: "cloudflare", address: "example.org", credential: "x" }),
  },
  "gateway.updateIntegration": { ...ADMINISTERS, request: body({ name: "x", revision: 1 }) },
  "gateway.testIntegration": ADMINISTERS,
  "gateway.deleteIntegration": ADMINISTERS,
  // A unit's traffic, as its console is: console.read, not the routing settings.
  "gateway.readAccessLog": {},
  "gateway.listDomains": SERVER_READ,
  "gateway.listProjectDomains": REACHED,
  "gateway.claimDomain": {
    ...ADMINISTERS,
    request: (ids) => ({ json: { portId: ids.portId, hostname: "x.example.com" } }),
  },
  "gateway.updateDomain": { ...ADMINISTERS, request: body({ originLock: true }) },
  "gateway.releaseDomain": ADMINISTERS,
  "gateway.retryDomain": ADMINISTERS,
  "gateway.verifyDomain": ORG_ADMIN,
  "gateway.getOrgDomainVerification": SEEN,
  "gateway.setOrgDomainVerification": {
    ...ORG_ADMIN,
    request: body({ approvedDomains: [], revision: 0 }),
  },
  "gateway.revokeProvenZone": { ...ORG_ADMIN, params: () => ({ zone: "example.com" }) },
  "gateway.getDomainSettings": NODE,
  "gateway.updateDomainSettings": {
    ...NODE,
    request: body({ revision: 1, dnsResolvers: ["1.1.1.1"] }),
  },
  "gateway.getGateway": NODE,
  "gateway.setPanelHostname": { ...NODE, request: body({ hostname: null }) },
  "gateway.reconcileGateway": NODE,
  "files.listFileRoots": {},
  "files.listFiles": { query: path("/data") },
  "files.readFile": { query: path("/data/x.txt") },
  "files.downloadFile": { query: path("/data/x.txt") },
  "files.searchFile": { query: () => "?path=%2Fdata%2Fx.txt&query=x" },
  "files.previewFile": { query: path("/data/x.png") },
  "files.writeFile": {
    ...WRITER,
    query: path("/data/x.txt"),
    request: () => ({ ...bytes, headers: { "if-match": "*" } }),
  },
  "files.makeDirectory": { ...WRITER, request: body({ path: "/data/x" }) },
  "files.renameFile": { ...WRITER, request: body({ from: "/data/x", to: "/data/y" }) },
  "files.deleteFile": { ...WRITER, request: body({ path: "/data/x" }) },
  "files.extractArchive": {
    ...WRITER,
    request: body({ archive: "/data/x.zip", into: "/data/x", replace: false }),
  },
  "files.compressArchive": {
    ...WRITER,
    request: body({ sources: ["/data"], archive: "/data/x.zip", replace: false }),
  },
  "files.createUpload": {
    ...WRITER,
    request: body({ path: "/data/x.bin", totalBytes: 2, ifMatch: null }),
  },
  "files.appendUploadChunk": { ...WRITER, query: () => "?offset=0", request: () => bytes },
  "files.completeUpload": WRITER,
  "files.abortUpload": WRITER,
  "backups.listBackupPolicies": SEEN,
  "backups.createBackupPolicy": {
    ...ADMINISTERS,
    request: body({ name: "x", tiers: { daily: 1 }, destination: { kind: "local" } }),
  },
  "backups.updateBackupPolicy": {
    ...ADMINISTERS,
    request: body({ tiers: { daily: 2 }, revision: 1 }),
  },
  "backups.deleteBackupPolicy": ADMINISTERS,
  "backups.listBackups": REACHED,
  "backups.getBackup": {},
  "backups.downloadBackup": {},
  "backups.deleteBackup": ADMINISTERS,
  "backups.backUpVolume": WRITER,
  "backups.restoreBackup": { ...ADMINISTERS, request: body({}) },
  "backups.uploadVolumeArchive": { ...ADMINISTERS, request: () => bytes },
  "builds.listBuilds": {},
  "builds.createBuild": {
    ...ADMINISTERS,
    request: body({ repository: TestBuilds.REPOSITORY, ref: "main" }),
  },
  "builds.getBuild": {},
  "builds.readBuildLog": {},
  "builds.cancelBuild": ADMINISTERS,
  "system.listPeople": NODE,
  "system.createPerson": {
    ...NODE,
    request: body({ username: "eve", password: PASSWORD }),
  },
  "system.updatePerson": { ...NODE_ADMIN, request: body({ disabled: false }) },
  "system.resetPassword": { ...NODE_ADMIN, request: body({ password: PASSWORD }) },
  "system.viewAsPerson": NODE_ADMIN,
  "system.revokePersonSessions": NODE_ADMIN,
  "system.getSystem": NODE,
  "system.readSystemLogs": NODE,
  "system.getSystemUpdate": NODE,
  "system.checkSystemUpdate": NODE,
  "system.startSystemUpdate": { ...NODE, request: body({}) },
  "system.restartSystem": NODE,
  "system.getNodeSettings": NODE,
  "system.updateNodeSettings": { ...NODE, request: body({ revision: 1, logLevel: "debug" }) },
  "system.getStartSettings": NODE,
  "system.updateStartSettings": {
    ...NODE,
    request: body({ maxConcurrentStarts: 2, readyTimeoutSeconds: 60, revision: 1 }),
  },
  "system.getDockerHubCredential": NODE,
  "system.updateDockerHubCredential": {
    ...NODE,
    request: body({ revision: 1, username: null }),
  },
  "system.getBuildSettings": NODE,
  "system.clearBuildCache": NODE,
  "system.updateBuildSettings": {
    ...NODE,
    request: body({
      cpuMillis: 1000,
      memoryBytes: 1024 * MiB,
      diskBytes: 2048 * MiB,
      timeoutMinutes: 1,
      revision: 1,
    }),
  },
  "system.listSystemBackups": NODE,
  "system.createSystemBackup": NODE,
  "system.deleteSystemBackup": {
    ...NODE_ADMIN,
    params: (ids) => ({ backupId: ids.systemBackupId }),
  },
  "system.getOffsiteBackups": NODE,
  "system.listOffsiteBackups": NODE,
  "system.testOffsiteBackups": NODE,
  "system.getMasterKey": NODE,
  "system.exportMasterKey": { ...NODE, request: body({ password: PASSWORD }) },
  "system.confirmMasterKey": { ...NODE, request: body({ key: "0".repeat(64) }) },
};

/** POSTs that read: what they take does not fit a query. */
const READ_BY_POST = [
  "access.check",
  "catalog.checkRecipe",
  "storage.previewManagedFile",
  "auth.previewPairing",
  "system.checkSystemUpdate",
];

/**
 * What answers a view for itself: whose it is, its way out, and what is the person's alone (all in
 * ViewAs.test.ts); and what asks for no credential.
 */
const NOT_VIEWED = [
  "auth.me",
  "auth.stopViewing",
  "auth.logout",
  "auth.listSessions",
  "access.listTokens",
  ...Arr.flatMap(Rec.toEntries(CASES), ([key, entry]) =>
    "untenanted" in entry && entry.untenanted === PUBLIC.untenanted ? [key] : [],
  ),
];

/** Org A's token is its Owner's: nobody else finds it, so there is no change to refuse. */
const NOT_NORAS = ["access.updateToken", "access.revokeToken"];

/** Reads that refuse even who holds their grant, as Org A has nothing they could answer with. */
const NOTHING_TO_READ = [
  "auth.previewPairing",
  "catalog.draftUnitRecipe",
  "files.readFile",
  "files.downloadFile",
  "files.searchFile",
  "files.previewFile",
  "backups.downloadBackup",
  "system.listOffsiteBackups",
];

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;

interface Endpoint {
  readonly key: string;
  readonly method: NonNullable<Request["method"]>;
  readonly path: string;
}

const endpointsOf = () => {
  const found: Array<Endpoint> = [];
  HttpApi.reflect(Api, {
    onGroup: () => undefined,
    onEndpoint: ({ group, endpoint }) => {
      const method = Option.getOrThrow(Arr.findFirst(METHODS, (one) => one === endpoint.method));
      found.push({
        key: `${group.identifier}.${endpoint.identifier}`,
        method,
        path: endpoint.path,
      });
    },
  });
  return found;
};

const isUntenanted = (entry: Probe | Untenanted): entry is Untenanted => "untenanted" in entry;

/** The contract's path with each `:param` replaced by that id. */
const routeOf = (endpoint: Endpoint, call: Call, ids: Ids) => {
  const named: Readonly<Record<string, string>> = { ...ids, ...call.params?.(ids) };
  const filled = endpoint.path.replace(/:(\w+)/gu, (whole, name: string) => named[name] ?? whole);
  return `${filled}${call.query?.(ids) ?? ""}`;
};

/** The route and body a probe sends, which differ between Org A's ids and unseen ones. */
const namedBy = (endpoint: Endpoint, call: Call, ids: Ids) =>
  `${routeOf(endpoint, call, ids)} ${Formatter.format(call.request?.(ids).json)}`;

const mask = (ids: Readonly<Record<string, string>>, text: string) =>
  Arr.reduce(Rec.toEntries(ids), text, (masked, [name, id]) =>
    Str.replaceAll(id, `<${name}>`)(masked),
  );

/** How each caller authenticates: a session cookie, a bearer token, or nothing. */
type Credentials = Readonly<Record<Who, Pick<Request, "cookie" | "bearer">>>;

/** What a caller learns from each call: status and whole body, the ids it named masked. */
const oracle = Effect.fn("Permissions.oracle")(function* <C extends Call>(
  send: Send,
  credentialOf: (call: C) => Pick<Request, "cookie" | "bearer">,
  calls: ReadonlyArray<readonly [Endpoint, C]>,
  ids: Ids,
) {
  return yield* Effect.forEach(
    calls,
    ([endpoint, call]) =>
      Effect.gen(function* () {
        const route = routeOf(endpoint, call, ids);
        const request = call.request?.(ids) ?? {};
        const sent = yield* send(route, {
          ...request,
          ...credentialOf(call),
          method: endpoint.method,
        });
        const answer = yield* answerText(sent.json);
        const named = yield* encodeJson(request.json ?? null).pipe(Effect.orDie);
        // A short link names only the code. A full ID in its refusal would disclose the target.
        const given =
          endpoint.key === "catalog.resolveLink" ? { code: IdSuffix.linkCodeOf(ids.unitId) } : ids;
        return {
          key: endpoint.key,
          asked: mask(given, `${endpoint.method} ${route} ${named}`),
          answer: mask(given, `${sent.status} ${answer}`),
          headers: mask(given, headerLines(sent)),
          status: sent.status,
        };
      }),
    { concurrency: 1 },
  );
});

/** Each answer that is not the one expected, as `key: got, not expected`. */
const unexpected = (
  seen: ReadonlyArray<{ readonly key: string; readonly status: number }>,
  expected: (index: number) => number,
) =>
  Arr.flatMap(seen, (one, index) => {
    const wanted = expected(index);
    return one.status === wanted ? [] : [`${one.key}: ${one.status}, not ${wanted}`];
  });

/** The event cursor a read answers at, which an engine outage moves without changing Org A. */
const CURSOR = /"cursor":"[^"]*"/gu;

/** Everything Org A's admin can read of it, to show a stranger's calls changed none of it. */
const snapshot = Effect.fn("Permissions.snapshot")(function* (
  send: Send,
  cookie: string,
  ids: Ids,
) {
  const reads = [
    `/api/orgs/${ids.orgId}`,
    `/api/orgs/${ids.orgId}/projects`,
    `/api/orgs/${ids.orgId}/roles`,
    `/api/orgs/${ids.orgId}/invites`,
    `/api/orgs/${ids.orgId}/shares`,
    `/api/orgs/${ids.orgId}/integrations`,
    `/api/orgs/${ids.orgId}/backup-policies`,
    `/api/memberships?scope=org:${ids.orgId}`,
    `/api/projects/${ids.projectId}`,
    `/api/projects/${ids.projectId}/units`,
    `/api/projects/${ids.projectId}/variables`,
    `/api/projects/${ids.projectId}/volumes`,
    `/api/projects/${ids.projectId}/backups`,
    `/api/projects/${ids.projectId}/builds`,
    `/api/units/${ids.unitId}`,
    `/api/units/${ids.unitId}/ports`,
    `/api/units/${ids.unitId}/variables`,
    `/api/units/${ids.unitId}/managed-files`,
    `/api/units/${ids.unitId}/key-patches`,
    `/api/units/${ids.unitId}/domains`,
    `/api/units/${ids.unitId}/files?path=%2Fdata`,
    `/api/volumes/${ids.volumeId}`,
    `/api/backups/${ids.backupId}`,
    `/api/builds/${ids.buildId}`,
    `/api/operations/${ids.operationId}`,
    "/api/me/tokens",
    "/api/node/roles",
    "/api/people",
    "/api/system/backups",
  ];
  return yield* Effect.forEach(
    reads,
    (read) =>
      Effect.flatMap(send.get(read, cookie), (sent) =>
        Effect.map(
          answerText(sent.json),
          (text) => `${read} ${sent.status} ${Str.replace(CURSOR, "")(text)}`,
        ),
      ),
    { concurrency: 1 },
  );
});

/** Org A with one of everything an id can name, made through the API by its Owner. */
const orgA = Effect.fn("Permissions.orgA")(function* (
  send: Send,
  cookie: string,
  admin: Principal,
  orgId: ContractIds.OrgId,
) {
  const post = (route: string, json: unknown, method: Request["method"] = "POST") =>
    send(route, { method, cookie, json });
  const { project, first: unit } = yield* seed(send, cookie, orgId);
  const range = yield* post(`/api/orgs/${orgId}/port-ranges`, {
    fromPort: 30_000,
    toPort: 30_010,
  }).pipe(bodyAs(Access.PortRange));
  const port = yield* post(`/api/units/${unit.id}/ports`, {
    containerPort: 8080,
    protocol: "tcp",
    http: true,
  }).pipe(bodyAs(Catalog.UnitPort));
  const role = yield* post(`/api/orgs/${orgId}/roles`, {
    name: "Watcher",
    permissions: SEES,
  }).pipe(bodyAs(Access.Role));
  const nodeRole = yield* post("/api/node/roles", {
    name: "Watcher",
    permissions: ["node.read"],
  }).pipe(bodyAs(Access.Role));
  const carol = yield* post("/api/people", {
    username: "carol",
    password: PASSWORD,
  }).pipe(bodyAs(System.Person));
  const membership = yield* post("/api/memberships", {
    personId: carol.id,
    scope: Access.orgScope(orgId),
    roleId: Access.VIEWER_ROLE_ID,
  }).pipe(bodyAs(Access.Membership));
  const invite = yield* post("/api/invites", {
    scope: Access.orgScope(orgId),
    roleId: Access.VIEWER_ROLE_ID,
  }).pipe(bodyAs(Access.InviteCreated));
  const token = yield* post("/api/me/tokens", {
    expiresAt: null,
    name: "agent",
    grants: [{ scope: `org:${orgId}`, roleId: Access.VIEWER_ROLE_ID }],
  }).pipe(bodyAs(Created));
  const third = yield* post("/api/orgs", { name: "third", budget: ADMIN.budget }).pipe(
    bodyAs(Access.Organisation),
  );
  const share = yield* post("/api/shares", {
    scope: `unit:${unit.id}`,
    receivingOrgId: third.id,
  }).pipe(bodyAs(Access.Share));
  const sessions = yield* send.get("/api/me/sessions", cookie).pipe(bodyAs(Access.SessionList));
  const volume = yield* makeVolume(send, cookie, project.id, "world");
  yield* TestLifecycle.mount(unit.id, volume.id, "/data");
  const file = yield* post(`/api/units/${unit.id}/managed-files`, {
    target: "/data/motd.txt",
    content: "hi",
  }).pipe(bodyAs(Runtime.ManagedFile));
  yield* post(
    `/api/units/${unit.id}/key-patches`,
    {
      target: "/data/server.properties",
      format: "properties",
      entries: [{ key: "motd", value: "hi" }],
      revision: null,
    },
    "PUT",
  );
  const integration = yield* post(`/api/orgs/${orgId}/integrations`, {
    name: "dns",
    kind: "cloudflare",
    address: "example.com",
    credential: "cf-token-0123456789abcdef",
  }).pipe(bodyAs(Gateway.Integration));
  const domain = yield* post(`/api/units/${unit.id}/domains`, {
    portId: port.id,
    hostname: "play.example.com",
  }).pipe(bodyAs(Gateway.Domain));
  const upload = yield* post(`/api/units/${unit.id}/uploads`, {
    path: "/data/up.bin",
    totalBytes: 2,
    ifMatch: null,
  }).pipe(bodyAs(Files.Upload));
  const policy = yield* post(`/api/orgs/${orgId}/backup-policies`, {
    name: "nightly",
    tiers: { daily: 7 },
    destination: { kind: "local" },
  }).pipe(bodyAs(Backups.BackupPolicy));
  const backupId = yield* TestLifecycle.backedUp(volume.id);
  const buildId = yield* TestBuilds.built(project.id);
  const systemBackup = yield* post("/api/system/backups", undefined).pipe(
    bodyAs(System.SystemBackup),
  );
  const runId = yield* ContractIds.make("run");
  yield* (yield* CommitCoordinator).commit(
    WriteSql.use((sql) =>
      Effect.as(
        sql`
          INSERT INTO run
            (id, unit_id, container_id, generation, started_at, engine_started_at, exited_at, cause)
          VALUES (${runId}, ${unit.id}, 'c0ffee', 1, 1, '1', 1, 'crash')
        `,
        { result: undefined },
      ),
    ),
  );
  const pairing = yield* send("/api/auth/pairings", {
    method: "POST",
    json: { name: "agent" },
  }).pipe(bodyAs(Pairings.PairingStarted));
  const operationId = yield* TestLifecycle.stuckOperation(admin, unit.id);
  const alertId = yield* TestOps.alerted(Access.unitScope(unit.id), `unit:${unit.id}`);
  const recipe = yield* post("/api/recipes", { ...RECIPE, slug: "paper", name: "Paper" }).pipe(
    bodyAs(Catalog.Recipe),
  );
  const revisions = yield* send
    .get(`/api/recipes/${recipe.id}/revisions`, cookie)
    .pipe(bodyAs(Catalog.RecipeRevisionList));
  const ids: Ids = {
    orgId,
    rangeId: range.id,
    roleId: role.id,
    nodeRoleId: nodeRole.id,
    membershipId: membership.id,
    inviteId: invite.invite.id,
    tokenId: token.token.id,
    shareId: share.id,
    sessionId: Arr.getUnsafe(sessions.sessions, 0).id,
    projectId: project.id,
    unitId: unit.id,
    portId: port.id,
    volumeId: volume.id,
    fileId: file.id,
    operationId,
    alertId,
    integrationId: integration.id,
    domainId: domain.id,
    uploadId: upload.id,
    policyId: policy.id,
    backupId,
    buildId,
    personId: carol.id,
    systemBackupId: systemBackup.id,
    recipeId: recipe.id,
    revisionId: Arr.getUnsafe(revisions.revisions, 0).id,
    runId,
    inviteCode: invite.code,
    pairingCode: pairing.code,
  };
  return ids;
});

layer(TestStore.platform, { buildPerTest: true })("api permissions", (it) => {
  it("classifies every OpenAPI operation, including the separately served streams", () => {
    // SSE permission is checked in Api.test.ts; upgrades require ConsoleStream.test.ts's socket.
    assert.deepStrictEqual(
      operations.map(({ id }) => id).toSorted(),
      [...Object.keys(CASES), "events.stream", "console.connect"].toSorted(),
    );
  });

  it("lets no endpoint classified as naming no organisation take one of its ids", () => {
    const tenanted = namedIds.filter((named) => {
      const entry = CASES[named.split(" ")[0] ?? ""];
      return entry !== undefined && isUntenanted(entry) && !UNOWNED.has(named);
    });
    assert.deepStrictEqual(tenanted, []);
  });

  it.effect(
    "resolves panel links within a single-server invitation",
    withSeed(function* ({ send, cookie: admin, project, first, second }, { org }) {
      yield* inviteBob(send, admin, Access.unitScope(first.id));
      const cookie = yield* signIn(send, "bob");
      for (const [kind, id] of [
        ["org", org],
        ["project", project.id],
        ["unit", first.id],
      ] as const) {
        const link = yield* send.get(`/api/links/${kind}/${IdSuffix.linkCodeOf(id)}`, cookie);
        assert.deepStrictEqual(link.json, { id, organisationId: org }, kind);
      }
      const hidden = IdSuffix.linkCodeOf(second.id);
      yield* answersProblem(send.get(`/api/links/unit/${hidden}`, cookie), 404);
      yield* answersProblem(send.get("/api/links/unit/short", cookie), 400);
    }),
  );

  it.effect(
    "never reassigns a deleted organisation's link, even when a live ID matches",
    withAdmin(function* ({ send, cookie }, { org }) {
      // A live long ID and a deleted one with its last ten digits, a live short ID and a deleted
      // long one ending in it, and a deleted organisation alone.
      const live = "org_2222222222222222k7m4t9k7m4";
      const short = "org_0k7m4t9k7m";
      yield* (yield* CommitCoordinator).commit(
        WriteSql.use((sql) =>
          Effect.as(
            sql`INSERT INTO organisation (id, name, created_at, updated_at, deleted_at)
                  VALUES (${live}, 'live', 1, 1, NULL),
                         ('org_1111111111111111k7m4t9k7m4', 'retired', 1, 1, 2),
                         (${short}, 'short', 1, 1, NULL),
                         ('org_11111111111111110k7m4t9k7m', 'older', 1, 1, 2),
                         ('org_1111111111111111zzzzzzzzzz', 'gone', 1, 1, 2)`,
            { result: undefined },
          ),
        ),
      );
      yield* answersProblem(send.get("/api/links/org/k7m4t9k7m4", cookie), 404);
      yield* answersProblem(send.get("/api/links/org/0k7m4t9k7m", cookie), 404);
      yield* answersProblem(send.get("/api/links/org/zzzzzzzzzz", cookie), 404);
      yield* answers(send.get(`/api/orgs/${live}`, cookie), 200);
      yield* answers(send.get(`/api/orgs/${org}`, cookie), 200);
    }),
  );

  it.effect(
    "resolves a short ID's link by its whole suffix, of whatever length",
    withAdmin(function* ({ send, cookie }) {
      const ids = ["org_k7m4t9", "org_k7m4t9k7m4", "org_k7m4t9k7m4t9"];
      yield* (yield* CommitCoordinator).commit(
        WriteSql.use((sql) =>
          Effect.as(
            sql`INSERT INTO organisation (id, name, created_at, updated_at)
                  VALUES (${ids[0]}, 'six', 1, 1), (${ids[1]}, 'ten', 1, 1),
                         (${ids[2]}, 'twelve', 1, 1)`,
            { result: undefined },
          ),
        ),
      );
      for (const id of ids) {
        const link = yield* send.get(`/api/links/org/${IdSuffix.linkCodeOf(id)}`, cookie);
        assert.deepStrictEqual(link.json, { id, organisationId: id });
      }
      // Never by a part of one: only a long ID is linked by its last ten digits.
      yield* answersProblem(send.get("/api/links/org/m4t9k7m4t9", cookie), 404);
    }),
  );

  it.effect(
    "names the parent of every kind of child ID to who may list it",
    withAdmin(function* ({ send, cookie }, { admin, org }) {
      const ids = yield* orgA(send, cookie, admin, org);
      const run = ids.runId;
      const parentOf = (id: string, who = cookie) => send.get(`/api/resources/${id}/parent`, who);
      for (const [id, parentId] of [
        [ids.portId, ids.unitId],
        [ids.domainId, ids.unitId],
        [ids.fileId, ids.unitId],
        [run, ids.unitId],
        [ids.integrationId, ids.orgId],
        [ids.policyId, ids.orgId],
        [ids.roleId, ids.orgId],
        [ids.rangeId, ids.orgId],
      ] as const) {
        const answered = yield* parentOf(id);
        assert.deepStrictEqual(answered.json, { id, parentId }, id);
      }
      yield* answersProblem(parentOf(Access.VIEWER_ROLE_ID), 404);
      const viewer = yield* signIn(send, "carol");
      for (const id of [ids.fileId, ids.roleId]) {
        assert.strictEqual((yield* parentOf(id, viewer)).status, 200, id);
      }
      // A role of nothing but the floor sees the place, but reads neither files nor roles:
      // those parents are as missing to it as no ID.
      const { cookie: member } = yield* holding(
        send,
        cookie,
        "dave",
        Access.orgScope(org),
        ContractIds.RoleId.make(ids.roleId),
      );
      for (const id of [run, ids.domainId]) {
        assert.strictEqual((yield* parentOf(id, member)).status, 200, id);
      }
      for (const id of [ids.fileId, ids.roleId]) {
        yield* answersProblem(parentOf(id, member), 404);
      }
    }),
  );

  it.effect(
    "refuse every endpoint to whoever lacks its grant, conceal Org A from strangers, and decide both before the engine",
    () =>
      TestLifecycle.world(({ admin, org }) =>
        Effect.gen(function* () {
          const endpoints = endpointsOf();
          assert.deepStrictEqual(
            Arr.map(endpoints, (endpoint) => endpoint.key).toSorted(),
            Object.keys(CASES).toSorted(),
            "every endpoint is probed or classified, and nothing else is",
          );
          const entries = Arr.flatMap(endpoints, (endpoint) => {
            const entry = CASES[endpoint.key];
            return entry === undefined ? [] : [[endpoint, entry] as const];
          });
          const probed = Arr.flatMap(entries, ([endpoint, entry]) =>
            isUntenanted(entry) ? [] : [[endpoint, entry] as const],
          );
          const guarded = Arr.flatMap(entries, ([endpoint, entry]) => {
            const refused = isUntenanted(entry) ? entry.refused : (entry.refused ?? MEMBER);
            return Arr.map(refused === null ? [] : Arr.ensure(refused), (refusal) =>
              Tuple.make(endpoint, { ...entry, refused: refusal }),
            );
          });
          const signedIn = Arr.filter(
            entries,
            ([, entry]) => !isUntenanted(entry) || entry.untenanted !== PUBLIC.untenanted,
          );

          const { send, cookie } = yield* asAdmin;
          const orgB = yield* send
            .post("/api/orgs", cookie, { name: "beta", budget: ADMIN.budget })
            .pipe(bodyAs(Access.Organisation));
          yield* inviteBob(send, cookie, Access.orgScope(orgB.id), Access.OWNER_ROLE_ID);
          const stranger = yield* signIn(send, "bob");
          const real = yield* orgA(send, cookie, admin, org);
          const fake = unseen(real);
          const { cookie: member } = yield* holding(
            send,
            cookie,
            "dave",
            Access.orgScope(org),
            ContractIds.RoleId.make(real.roleId),
          );
          const viewer = yield* signIn(send, "carol");
          const third = Arr.findFirst(
            (yield* send.get("/api/orgs", cookie).pipe(bodyAs(Access.OrganisationList)))
              .organisations,
            (each) => each.name === "third",
          );
          const { cookie: receiver } = yield* holding(
            send,
            cookie,
            "rita",
            Access.orgScope(Option.getOrThrow(third).id),
            Access.OWNER_ROLE_ID,
          );
          const { cookie: operator } = yield* holding(
            send,
            cookie,
            "oscar",
            Access.orgScope(org),
            Access.OPERATOR_ROLE_ID,
          );
          const { cookie: owner } = yield* holding(
            send,
            cookie,
            "erin",
            Access.orgScope(org),
            Access.OWNER_ROLE_ID,
          );
          const { secret: bearer } = yield* mint(send, owner, [
            { scope: `org:${org}`, roleId: Access.OWNER_ROLE_ID },
          ]);
          const credentials: Credentials = {
            anonymous: {},
            stranger: { cookie: stranger },
            receiver: { cookie: receiver },
            member: { cookie: member },
            viewer: { cookie: viewer },
            operator: { cookie: operator },
            owner: { cookie: owner },
            token: { bearer },
          };

          /** Every walk over Org A's real ids, with the engine as it is now. */
          const walks = Effect.gen(function* () {
            const concealed = yield* oracle(send, () => credentials.stranger, probed, real);
            const refusals = yield* oracle(
              send,
              (call) => credentials[call.refused.who],
              guarded,
              real,
            );
            const anonymous = yield* oracle(send, () => credentials.anonymous, signedIn, real);
            return { concealed, refusals, anonymous };
          });

          const before = yield* snapshot(send, cookie, real);
          const ready = yield* walks;
          const never = yield* oracle(send, () => credentials.stranger, probed, fake);
          yield* TestLifecycle.engineDown;
          const down = yield* walks;
          yield* TestLifecycle.engineUp;
          const after = yield* snapshot(send, cookie, real);

          const blind = Arr.filter(
            probed,
            ([endpoint, probe]) =>
              namedBy(endpoint, probe, real) === namedBy(endpoint, probe, fake),
          );
          assert.deepStrictEqual(
            Arr.map(blind, ([endpoint]) => endpoint.key),
            [],
            "every probe names one of Org A's ids",
          );
          const told = (seen: typeof ready.concealed) =>
            Arr.map(seen, (one) => `${one.key}: ${one.asked} → ${one.answer}`);
          const headed = (seen: typeof ready.concealed) =>
            Arr.map(seen, (one) => `${one.key}: ${one.answer}\n${one.headers}`);
          assert.deepStrictEqual(
            headed(ready.concealed),
            headed(never),
            "a stranger learns nothing",
          );
          assert.deepStrictEqual(
            unexpected(ready.concealed, (index) => Arr.getUnsafe(probed, index)[1].status ?? 404),
            [],
            "a stranger gets each endpoint's concealing answer",
          );
          assert.deepStrictEqual(
            unexpected(ready.refusals, (index) => Arr.getUnsafe(guarded, index)[1].refused.status),
            [],
            "whoever lacks an endpoint's grant gets its refusal",
          );
          assert.deepStrictEqual(
            unexpected(ready.anonymous, () => 401),
            [],
            "no credential, no answer",
          );
          assert.deepStrictEqual(
            Arr.filter(guarded, ([, entry]) => entry.refused.status < 400).map(([e]) => e.key),
            [],
            "a refusal refuses",
          );
          assert.deepStrictEqual(
            {
              concealed: told(down.concealed),
              refusals: told(down.refusals),
              anonymous: told(down.anonymous),
            },
            {
              concealed: told(ready.concealed),
              refusals: told(ready.refusals),
              anonymous: told(ready.anonymous),
            },
            "a refused caller learns nothing of the engine",
          );
          assert.deepStrictEqual(after, before, "no refused call changed anything of Org A");
        }),
      ),
  );

  it.effect(
    "lets nobody viewing as someone else change anything that person could, and shows what they see",
    () =>
      TestLifecycle.world(({ admin, org }) =>
        Effect.gen(function* () {
          const { send, cookie } = yield* asAdmin;
          const real = yield* orgA(send, cookie, admin, org);
          // Nora holds everything there is, so nothing is refused for want of a grant.
          const { cookie: nora } = yield* holding(
            send,
            cookie,
            "nora",
            Access.orgScope(org),
            Access.OWNER_ROLE_ID,
          );
          const { person } = yield* send.get("/api/me", nora).pipe(bodyAs(Access.Me));
          yield* answers(
            send.post("/api/memberships", cookie, {
              personId: person.id,
              scope: Access.NODE_SCOPE,
              roleId: Access.NODE_ADMIN_ROLE_ID,
            }),
            201,
          );
          const viewing = yield* signIn(send);
          // Checked once already, so each walk finds the same release waiting.
          yield* answers(send.post("/api/system/update/check", cookie), 200);
          yield* answers(send.post(`/api/people/${person.id}/view`, viewing), 204);

          const calls = Arr.flatMap(endpointsOf(), (endpoint) => {
            const entry = CASES[endpoint.key];
            return entry === undefined || Arr.contains(NOT_VIEWED, endpoint.key)
              ? []
              : [[endpoint, entry] as const];
          });
          const isRead = ([endpoint]: (typeof calls)[number]) =>
            endpoint.method === "GET" || Arr.contains(READ_BY_POST, endpoint.key);
          const changes = Arr.filter(calls, (call) => !isRead(call));
          const reads = Arr.filter(calls, isRead);

          const before = yield* snapshot(send, cookie, real);
          const refused = yield* oracle(send, () => ({ cookie: viewing }), changes, real);
          const seen = yield* oracle(send, () => ({ cookie: viewing }), reads, real);
          const own = yield* oracle(send, () => ({ cookie: nora }), reads, real);
          const after = yield* snapshot(send, cookie, real);

          assert.deepStrictEqual(
            Arr.flatMap(refused, ({ answer, asked, key }) =>
              (answer.startsWith("403 ") && answer.includes("read-only")) ||
              (Arr.contains(NOT_NORAS, key) && answer.startsWith("404 "))
                ? []
                : [`${key}: ${asked} → ${answer}`],
            ),
            [],
            "every change is refused as read-only",
          );
          assert.deepStrictEqual(
            Arr.flatMap(own, ({ answer, key }) => (answer.startsWith("2") ? [] : [key])),
            NOTHING_TO_READ,
            "every read answers whoever holds its grant",
          );
          const told = (answers: typeof seen) =>
            Arr.map(answers, ({ answer, key }) => `${key}: ${Str.replace(CURSOR, "")(answer)}`);
          assert.deepStrictEqual(told(seen), told(own), "a view reads what its person reads");
          assert.deepStrictEqual(after, before, "no refused call changed anything");
        }),
      ),
  );
});
