/**
 * Every change the API takes says what it was based on, or why it needs nothing. A new mutating
 * endpoint fails here until it is classified: `base` fields its request schema requires, each with
 * a case below where someone else writes between the read and the write and the write is refused
 * without changing anything, and the same write without the field is malformed; `oneOf` the same,
 * for an endpoint whose handler takes one of two ways to say it; or `none` with the reason no
 * person's work can be lost without one. There is no third way: every caller reads, then writes
 * with what it read.
 */
import { Access, Api, Backups, Catalog, Files, Gateway, Runtime, System } from "@alloco/contract";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { OpenApi } from "effect/http-api";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

import type { Authenticator } from "#access/Authenticator.ts";
import { recipeYaml } from "#catalog/TestRecipes.ts";
import * as FakeHelpers from "#lifecycle/FakeHelpers.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  as,
  harness,
  makeVolume,
  MiB,
  refused,
  refusedLater,
  type Request,
  seed,
  type Send,
  signIn,
} from "./TestHttp.ts";

type Precondition =
  /** Where the request names what it read, required: `body.`, `header.` or `query.` and a path. */
  | { readonly base: ReadonlyArray<string> }
  /** Ways to name it, all optional in the schema: the handler refuses a request naming none. */
  | { readonly oneOf: ReadonlyArray<string> }
  /** Why it needs none. */
  | { readonly none: string };

const CREATES = { none: "creates something new: the node refuses a name or path already taken" };
const REMOVES = {
  none: "removes what it names, after the person confirmed it; anything in use refuses it",
};
const ACTS = { none: "an action on the thing as it is now, never an edit of what was read" };
const OWN = { none: "the caller's own session, token or upload: nobody else edits it" };
const ONE_FIELD = {
  none: "sets one field to the value asked, per request: the later decision wins, nothing else reverts",
};
const READS = { none: "reads, or checks, and changes nothing a person edits" };
const REVISION = { base: ["body.revision"] };

const TABLE: Readonly<Record<string, Precondition>> = {
  "auth.startPairing": { none: "issues a new one-time code" },
  "auth.claimPairing": { none: "the private poll key collects the result once" },
  "auth.previewPairing": { none: "looks up the request without changing it" },
  "auth.approvePairing": { none: "the first decision consumes the code" },
  "auth.denyPairing": { none: "the first decision consumes the code" },
  "auth.logout": OWN,
  "auth.revokeSession": OWN,
  "auth.acceptInvite": CREATES,
  "auth.bootstrap": { none: "runs once on a node nobody set up yet, refused after" },
  "auth.login": OWN,
  "auth.signUp": CREATES,
  "access.createOrganisation": CREATES,
  "access.updateOrganisation": REVISION,
  "access.deleteOrganisation": REMOVES,
  "access.setBudget": REVISION,
  "access.addPortRange": CREATES,
  "access.setPortRanges": REVISION,
  "access.setRecipePolicy": REVISION,
  "access.releasePortRange": REMOVES,
  "access.createRole": CREATES,
  "access.duplicateRole": CREATES,
  "access.updateRole": REVISION,
  "access.deleteRole": REMOVES,
  "access.createNodeRole": CREATES,
  "access.duplicateNodeRole": CREATES,
  "access.updateNodeRole": REVISION,
  "access.deleteNodeRole": REMOVES,
  "access.grantMembership": CREATES,
  "access.updateMembership": ONE_FIELD,
  "access.removeMembership": REMOVES,
  "access.createInvite": CREATES,
  "access.withdrawInvite": REMOVES,
  "access.mintToken": CREATES,
  "access.updateToken": OWN,
  "access.revokeToken": OWN,
  "access.createShare": CREATES,
  "access.revokeShare": REMOVES,
  "access.check": READS,
  "catalog.createProject": CREATES,
  "catalog.updateProject": REVISION,
  "catalog.deleteProject": REMOVES,
  "catalog.createUnit": CREATES,
  "catalog.updateUnit": REVISION,
  "catalog.deleteUnit": REMOVES,
  "catalog.addPort": CREATES,
  "catalog.updatePort": ONE_FIELD,
  "catalog.removePort": REMOVES,
  "catalog.editProjectVariables": { base: ["body.edits[].revision"] },
  "catalog.revealProjectSecret": READS,
  "catalog.editUnitVariables": { base: ["body.edits[].revision"] },
  "catalog.revealUnitSecret": READS,
  "catalog.createRecipe": CREATES,
  "catalog.updateRecipe": REVISION,
  "catalog.deleteRecipe": REMOVES,
  "storage.createVolume": CREATES,
  "storage.deleteVolume": REMOVES,
  "storage.updateVolumeCap": REVISION,
  "storage.setVolumeBackupPolicy": REVISION,
  "storage.createManagedFile": CREATES,
  "storage.updateManagedFile": { base: ["body.revision"] },
  "storage.deleteManagedFile": { base: ["query.revision"] },
  "storage.setKeyPatch": { base: ["body.revision"] },
  "storage.deleteKeyPatch": { base: ["query.revision"] },
  "runtime.startUnit": ACTS,
  "runtime.stopUnit": ACTS,
  "runtime.restartUnit": ACTS,
  "runtime.redeployUnit": ACTS,
  "runtime.runInstall": ACTS,
  "runtime.runUpdate": ACTS,
  "runtime.runReinstall": ACTS,
  "runtime.cancelUnitWait": ACTS,
  "runtime.recheckNodeHealth": ACTS,
  "operations.recoverOperation": {
    none: "refused once the operation no longer waits on a decision",
  },
  "alerts.acknowledgeAlert": ACTS,
  "alerts.resolveAlert": ACTS,
  "console.sendConsoleCommand": ACTS,
  "console.execInUnit": ACTS,
  "gateway.createIntegration": CREATES,
  "gateway.updateIntegration": { base: ["body.revision"] },
  "gateway.deleteIntegration": REMOVES,
  "gateway.claimDomain": CREATES,
  "gateway.updateDomain": {
    none: "not offered by the panel; sets the DNS integration and origin lock asked",
  },
  "gateway.releaseDomain": REMOVES,
  "gateway.retryDomain": ACTS,
  "gateway.verifyDomain": ACTS,
  "gateway.setOrgDomainVerification": REVISION,
  "gateway.revokeProvenZone": REMOVES,
  "gateway.updateDomainSettings": REVISION,
  "gateway.setPanelHostname": {
    none: "sets the panel hostname, and the DNS integration and origin lock asked; ones left out stay",
  },
  "gateway.reconcileGateway": ACTS,
  "files.writeFile": { oneOf: ["header.if-match", "query.createOnly"] },
  "files.makeDirectory": { none: "makes what is missing and never replaces anything" },
  "files.renameFile": { none: "never replaces what its new name already names" },
  "files.deleteFile": REMOVES,
  "files.extractArchive": { base: ["body.replace"] },
  "files.compressArchive": { base: ["body.replace"] },
  "files.createUpload": { base: ["body.ifMatch"] },
  "files.appendUploadChunk": OWN,
  "files.completeUpload": { none: "lands only over what its create named, checked again here" },
  "files.abortUpload": OWN,
  "backups.createBackupPolicy": CREATES,
  "backups.updateBackupPolicy": REVISION,
  "backups.deleteBackupPolicy": REMOVES,
  "backups.deleteBackup": REMOVES,
  "backups.backUpVolume": ACTS,
  "backups.uploadVolumeArchive": {
    none: "stores an archive beside the volume; nothing changes until it is restored",
  },
  "backups.restoreBackup": {
    none: "replaces a volume's data with the backup's by design, after the person confirmed it",
  },
  "builds.createBuild": CREATES,
  "builds.cancelBuild": ACTS,
  "system.createPerson": CREATES,
  "system.updatePerson": ONE_FIELD,
  "system.resetPassword": ONE_FIELD,
  "system.revokePersonSessions": ACTS,
  "system.updateBuildSettings": REVISION,
  "system.updateStartSettings": REVISION,
  "system.updateDockerHubCredential": REVISION,
  "system.createSystemBackup": ACTS,
  "system.checkSystemUpdate": READS,
  "system.startSystemUpdate": {
    none: "installs the latest release the node checked, refused while another update runs",
  },
  "system.deleteSystemBackup": REMOVES,
};

const spec = OpenApi.fromApi(Api);

type Json = Readonly<Record<string, unknown>>;

const isJson = (value: unknown): value is Json => typeof value === "object" && value !== null;

const schemaOf = (schema: unknown): Json => {
  if (!isJson(schema)) return {};
  const ref = schema["$ref"];
  if (typeof ref !== "string") return schema;
  return schemaOf(spec.components.schemas[ref.slice(ref.lastIndexOf("/") + 1)]);
};

/** The alternatives a schema accepts, its own `anyOf`/`oneOf` flattened, or itself. */
const variantsOf = (schema: unknown): ReadonlyArray<Json> => {
  const resolved = schemaOf(schema);
  const nested = [resolved["anyOf"], resolved["oneOf"]].flatMap((each) =>
    Array.isArray(each) ? each : [],
  );
  return nested.length === 0 ? [resolved] : nested.flatMap(variantsOf);
};

type Presence = "required" | "optional" | "missing";

const combined = (found: ReadonlyArray<Presence>): Presence =>
  found.every((each) => each === "missing")
    ? "missing"
    : found.every((each) => each === "required")
      ? "required"
      : "optional";

/**
 * Whether `path` (`a.b`, `a[].b`) must be sent: required in every variant that names it at each
 * step. A variant naming nothing there (a `keep` edit) carries no base to send.
 */
const presenceIn = (schema: unknown, path: ReadonlyArray<string>): Presence => {
  const [head, ...rest] = path;
  if (head === undefined) return "required";
  const many = head.endsWith("[]");
  const name = many ? head.slice(0, -2) : head;
  const found = variantsOf(schema).flatMap((variant): ReadonlyArray<Presence> => {
    const properties = isJson(variant["properties"]) ? variant["properties"] : {};
    if (!(name in properties)) return [];
    const required = Array.isArray(variant["required"]) && variant["required"].includes(name);
    const property = properties[name];
    const inner = many ? variantsOf(property).flatMap((list) => list["items"] ?? []) : [property];
    return inner.map((next) => {
      const below = presenceIn(next, rest);
      return required || below === "missing" ? below : "optional";
    });
  });
  return found.length === 0 ? "missing" : combined(found);
};

/** Whether `place` (`body.`, `query.` or `header.` and a name) must be in `operation`'s request. */
const presenceOf = (operation: Json, place: string): Presence => {
  const [where = "", ...path] = place.split(".");
  if (where === "body") {
    const body = isJson(operation["requestBody"]) ? operation["requestBody"] : {};
    const content = isJson(body["content"]) ? body["content"] : {};
    const json = isJson(content["application/json"]) ? content["application/json"] : {};
    const presence = presenceIn(json["schema"], path);
    return presence === "required" && body["required"] !== true ? "optional" : presence;
  }
  const parameters = Array.isArray(operation["parameters"]) ? operation["parameters"] : [];
  const parameter: unknown = parameters.find(
    (each: unknown) => isJson(each) && each["in"] === where && each["name"] === path.join("."),
  );
  if (!isJson(parameter)) return "missing";
  return parameter["required"] === true ? "required" : "optional";
};

/** Every field path a request body schema names: `a`, `a.b`, `a[].b`, any of its variants'. */
const fieldsOf = (schema: unknown, prefix = ""): ReadonlyArray<string> =>
  variantsOf(schema).flatMap((variant) => {
    const properties = isJson(variant["properties"]) ? Object.entries(variant["properties"]) : [];
    const items = variant["items"];
    return [
      ...properties.flatMap(([name, property]) => [
        `${prefix}${name}`,
        ...fieldsOf(property, `${prefix}${name}.`),
      ]),
      ...(items === undefined ? [] : fieldsOf(items, `${prefix.replace(/\.$/u, "")}[].`)),
    ];
  });

/** The places one operation's request can name something: its body fields, headers and query. */
const placesOf = (operation: Json): ReadonlyArray<string> => {
  const parameters = Array.isArray(operation["parameters"]) ? operation["parameters"] : [];
  const named = parameters.flatMap((parameter: unknown) =>
    isJson(parameter) && typeof parameter["name"] === "string"
      ? [`${String(parameter["in"])}.${parameter["name"]}`]
      : [],
  );
  const body = isJson(operation["requestBody"]) ? operation["requestBody"]["content"] : undefined;
  const json = isJson(body) && isJson(body["application/json"]) ? body["application/json"] : {};
  return [...named, ...fieldsOf(json["schema"]).map((field) => `body.${field}`)];
};

const MUTATING = new Set(["post", "put", "patch", "delete"]);

const operations = Object.values(spec.paths).flatMap((path) =>
  Object.entries(path).flatMap(([method, operation]: [string, unknown]) =>
    MUTATING.has(method) && isJson(operation) && typeof operation["operationId"] === "string"
      ? [{ id: operation["operationId"], operation }]
      : [],
  ),
);

const fieldsListed = (listed: Precondition): ReadonlyArray<string> =>
  "base" in listed ? listed.base : "oneOf" in listed ? listed.oneOf : [];

/** What a stale case gets: a signed-in admin, their organisation, and a server mounting `/data`. */
interface Stage {
  readonly send: Send;
  readonly cookie: string;
  readonly org: string;
  readonly project: Catalog.Project;
  /** The server's URL, `/v1/units/:unitId`. */
  readonly unit: string;
  /** The URL of the volume it mounts at `/data`, `/v1/volumes/:volumeId`. */
  readonly volume: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * One person's write, based on what they read before someone else wrote: refused with `code`,
 * after which `read` answers exactly what it answered before.
 */
interface Stale {
  readonly read: Effect.Effect<unknown, never, Authenticator>;
  readonly url: string;
  readonly request: Request;
  readonly code: string;
}

/** `request` as the person sends it, with their session. */
const sendAs = (stage: Stage, url: string, request: Request) =>
  stage.send(url, { ...request, cookie: stage.cookie });

/** What `url` answers, decoded as `schema` and narrowed by `pick`. */
const reading = <S extends Schema.Top & { readonly DecodingServices: never }, A>(
  stage: Stage,
  url: string,
  schema: S,
  pick: (read: S["Type"]) => A,
) =>
  stage.send(url, { cookie: stage.cookie }).pipe(
    Effect.flatMap((sent) => as(schema)(sent.json)),
    Effect.map(pick),
  );

/** Someone else writes `text` at `path`, whatever is there. */
const writeOver = (stage: Stage, path: string, text: string) =>
  answers(
    stage.send(`${stage.unit}/files/content?path=${path}`, {
      method: "PUT",
      cookie: stage.cookie,
      bytes: encoder.encode(text),
      headers: { "if-match": "*" },
    }),
    200,
  );

/** What `path` holds and the version a read names. */
const readFile = (stage: Stage, path: string) =>
  Effect.map(
    stage.send(`${stage.unit}/files/content?path=${path}`, { cookie: stage.cookie }),
    (read) => ({
      text: decoder.decode(read.bytes),
      version: read.headers[Files.FILE_VERSION_HEADER] ?? "",
    }),
  );

/** Someone else's write, which must land. */
const theirs = <A>(
  stage: Stage,
  url: string,
  request: Request,
  schema: Schema.Codec<A, unknown> & { readonly DecodingServices: never },
) => sendAs(stage, url, request).pipe(Effect.flatMap((sent) => as(schema)(sent.json)));

/**
 * Reads `MOTD`, someone else edits it, then removes it and sets it again: an edit based on the
 * first read is refused, even though a revision counted per row would start over and match it.
 */
const variablesCase = (urlOf: (stage: Stage) => string) =>
  Effect.fn("Preconditions.staleVariables")(function* (stage: Stage) {
    const url = urlOf(stage);
    const edits = (edit: Readonly<Record<string, unknown>>): Request => ({
      method: "POST",
      json: { edits: [{ key: "MOTD", ...edit }] },
    });
    const set = (value: string, revision: number | null) =>
      edits({ op: "set", kind: "value", value, revision });
    const motd = reading(stage, url, Catalog.VariableList, (list) =>
      list.variables.map((one) => ({ value: one.value, revision: one.revision })),
    );
    yield* answers(sendAs(stage, url, set("first", null)), 200);
    const [read] = yield* motd;
    const at = read?.revision ?? null;
    yield* answers(sendAs(stage, url, set("theirs", at)), 200);
    const stale = yield* refused(sendAs(stage, url, set("mine", at)), 409);
    assert.strictEqual(stale.code, "stale_revision");
    // A name someone else added since the list was read is not overwritten as new either.
    const added = yield* refused(sendAs(stage, url, set("mine", null)), 409);
    assert.strictEqual(added.code, "stale_revision");
    const [changed] = yield* motd;
    yield* answers(sendAs(stage, url, edits({ op: "remove", revision: changed?.revision })), 200);
    yield* answers(sendAs(stage, url, set("again", null)), 200);
    const [again] = yield* motd;
    assert.notStrictEqual(again?.revision, at, "a key set again never repeats a revision");
    return { read: motd, url, request: set("mine", at), code: "stale_revision" } satisfies Stale;
  });

/** A managed file read at its first revision, then edited by someone else. */
const managedFile = Effect.fn("Preconditions.managedFile")(function* (
  stage: Stage,
  target: string,
) {
  const files = `${stage.unit}/managed-files`;
  const made = yield* theirs(
    stage,
    files,
    { method: "POST", json: { target, content: "read" } },
    Runtime.ManagedFile,
  );
  const url = `${files}/${made.id}`;
  yield* theirs(
    stage,
    url,
    { method: "PATCH", json: { content: "theirs", revision: made.revision } },
    Runtime.ManagedFile,
  );
  const read = reading(stage, files, Runtime.ManagedFileList, (list) =>
    list.files.map((one) => one.content),
  );
  return { url, revision: made.revision, read };
});

/** A key patch read when set, then replaced by someone else. */
const keyPatch = Effect.fn("Preconditions.keyPatch")(function* (stage: Stage, target: string) {
  const patches = `${stage.unit}/key-patches`;
  const put = (value: string, revision: number | null): Request => ({
    method: "PUT",
    json: { target, format: "properties", entries: [{ key: "motd", value }], revision },
  });
  const made = yield* theirs(stage, patches, put("read", null), Runtime.KeyPatch);
  yield* theirs(stage, patches, put("theirs", made.revision), Runtime.KeyPatch);
  const read = reading(stage, patches, Runtime.KeyPatchList, (list) =>
    list.patches.map((one) => one.entries),
  );
  return { put, patches, target, revision: made.revision, read };
});

/** The organisation as the person reads it. */
const organisation = (stage: Stage) =>
  reading(stage, `/v1/orgs/${stage.org}`, Access.OrganisationSnapshot, (read) => read.organisation);

/** Reads the organisation, someone else sends `ours` as theirs, then the person sends `mine`. */
const organisationCase = (
  path: string,
  method: "PATCH" | "PUT",
  ours: Readonly<Record<string, unknown>>,
  mine: Readonly<Record<string, unknown>>,
) =>
  Effect.fn("Preconditions.staleOrganisation")(function* (stage: Stage) {
    const url = `/v1/orgs/${stage.org}${path}`;
    const read = yield* organisation(stage);
    yield* theirs(
      stage,
      url,
      { method, json: { ...ours, revision: read.revision } },
      Access.Organisation,
    );
    return {
      read: organisation(stage),
      url,
      request: { method, json: { ...mine, revision: read.revision } },
      code: "stale_revision",
    } satisfies Stale;
  });

const LEVELS = {
  console: "read",
  power: "read",
  data: "read",
  config: "read",
  network: "read",
  access: "none",
  node: "none",
} as const;

/** A custom role in `roles` that someone else renamed after it was read. */
const staleRole = Effect.fn("Preconditions.staleRole")(function* (
  stage: Stage,
  roles: string,
  levels: Access.Levels,
) {
  const made = yield* theirs(
    stage,
    roles,
    { method: "POST", json: { name: "Helper", levels } },
    Access.Role,
  );
  const url = `${roles}/${made.id}`;
  const edit = (name: string): Request => ({
    method: "PATCH",
    json: { name, levels, revision: made.revision },
  });
  yield* theirs(stage, url, edit("Theirs"), Access.Role);
  const read = reading(stage, roles, Access.RoleList, (list) =>
    list.roles.filter((role) => role.id === made.id),
  );
  return { read, url, request: edit("Mine"), code: "stale_revision" } satisfies Stale;
});

/** Two of the organisation's backup policies. */
const policies = Effect.fn("Preconditions.policies")(function* (stage: Stage, prefix: string) {
  const url = `/v1/orgs/${stage.org}/backup-policies`;
  const make = (name: string) =>
    theirs(
      stage,
      url,
      {
        method: "POST",
        json: { name, tiers: { daily: 1 }, destination: { kind: "local" } },
      },
      Backups.BackupPolicy,
    );
  return [yield* make(`${prefix}-nightly`), yield* make(`${prefix}-weekly`)] as const;
});

/** The server's volume as the person reads it. */
const volumeOf = (stage: Stage) =>
  Effect.succeed({
    url: stage.volume,
    read: reading(stage, stage.volume, Runtime.VolumeSnapshot, (read) => read.volume),
  });

/**
 * One case per operation with a base: what the person read, someone else's write in between,
 * then the person's write based on the read, which must be refused and change nothing.
 */
const STALE: Readonly<
  Record<string, (stage: Stage) => Effect.Effect<Stale, never, Authenticator>>
> = {
  "access.updateOrganisation": organisationCase("", "PATCH", { name: "theirs" }, { name: "mine" }),
  "access.setBudget": organisationCase(
    "/budget",
    "PUT",
    { cpuMillis: 4000, memoryMiB: 8192, diskMiB: 51_200 },
    { cpuMillis: 2000, memoryMiB: 4096, diskMiB: 51_200 },
  ),
  "access.setPortRanges": organisationCase(
    "/port-ranges",
    "PUT",
    { ranges: [{ fromPort: 30_000, toPort: 30_009 }] },
    { ranges: [{ fromPort: 31_000, toPort: 31_009 }] },
  ),
  "access.setRecipePolicy": organisationCase(
    "/recipe-policy",
    "PUT",
    { recipesOnly: true, allowedRecipeIds: null },
    { recipesOnly: false, allowedRecipeIds: [] },
  ),
  "access.updateRole": (stage: Stage) => staleRole(stage, `/v1/orgs/${stage.org}/roles`, LEVELS),
  "access.updateNodeRole": (stage: Stage) =>
    staleRole(stage, "/v1/node/roles", { ...LEVELS, node: "read" }),
  "catalog.updateProject": Effect.fn("Preconditions.staleUpdateProject")(function* (stage: Stage) {
    const url = `/v1/projects/${stage.project.id}`;
    const rename = (name: string): Request => ({
      method: "PATCH",
      json: { name, revision: stage.project.revision },
    });
    yield* theirs(stage, url, rename("theirs"), Catalog.Project);
    const read = reading(stage, url, Catalog.ProjectSnapshot, (snapshot) => snapshot.project);
    return { read, url, request: rename("mine"), code: "stale_revision" } satisfies Stale;
  }),
  "catalog.updateUnit": Effect.fn("Preconditions.staleUpdateUnit")(function* (stage: Stage) {
    const read = reading(stage, stage.unit, Catalog.UnitSnapshot, ({ unit }) => ({
      name: unit.name,
      revision: unit.revision,
      limits: unit.limits,
    }));
    const before = yield* read;
    const rename = (name: string): Request => ({
      method: "PATCH",
      json: { name, revision: before.revision },
    });
    yield* theirs(stage, stage.unit, rename("theirs"), Catalog.UnitChange);
    return {
      read,
      url: stage.unit,
      request: rename("mine"),
      code: "stale_revision",
    } satisfies Stale;
  }),
  "catalog.editProjectVariables": variablesCase(
    ({ project }) => `/v1/projects/${project.id}/variables`,
  ),
  "catalog.editUnitVariables": variablesCase(({ unit }) => `${unit}/variables`),
  "catalog.updateRecipe": Effect.fn("Preconditions.staleUpdateRecipe")(function* (stage: Stage) {
    const made = yield* theirs(
      stage,
      "/v1/recipes",
      { method: "POST", json: { slug: "paper", name: "Paper", yaml: recipeYaml("one") } },
      Catalog.Recipe,
    );
    const url = `/v1/recipes/${made.id}`;
    const edit = (yaml: string): Request => ({
      method: "PATCH",
      json: { yaml, revision: made.revision },
    });
    yield* theirs(stage, url, edit(recipeYaml("theirs")), Catalog.Recipe);
    const read = reading(stage, url, Catalog.RecipeSnapshot, (snapshot) => snapshot.recipe);
    return { read, url, request: edit(recipeYaml("mine")), code: "stale_revision" } satisfies Stale;
  }),
  "storage.updateVolumeCap": Effect.fn("Preconditions.staleUpdateVolumeCap")(function* (
    stage: Stage,
  ) {
    const volume = yield* volumeOf(stage);
    const before = yield* volume.read;
    const url = `${volume.url}/cap`;
    const cap = (capBytes: number): Request => ({
      method: "PATCH",
      json: { capBytes, revision: before.revision },
    });
    yield* theirs(stage, url, cap(96 * MiB), Runtime.Volume);
    return {
      read: volume.read,
      url,
      request: cap(128 * MiB),
      code: "stale_revision",
    } satisfies Stale;
  }),
  "storage.setVolumeBackupPolicy": Effect.fn("Preconditions.staleSetVolumeBackupPolicy")(function* (
    stage: Stage,
  ) {
    const volume = yield* volumeOf(stage);
    const before = yield* volume.read;
    const [nightly, weekly] = yield* policies(stage, "vol");
    const url = `${volume.url}/backup-policy`;
    const attach = (policy: Backups.BackupPolicy): Request => ({
      method: "PUT",
      json: { backupPolicyId: policy.id, revision: before.revision },
    });
    yield* theirs(stage, url, attach(nightly), Runtime.Volume);
    return {
      read: volume.read,
      url,
      request: attach(weekly),
      code: "stale_revision",
    } satisfies Stale;
  }),
  "backups.updateBackupPolicy": Effect.fn("Preconditions.staleUpdateBackupPolicy")(function* (
    stage: Stage,
  ) {
    const [nightly] = yield* policies(stage, "pol");
    const url = `/v1/backup-policies/${nightly.id}`;
    const keep = (daily: number): Request => ({
      method: "PATCH",
      json: { tiers: { daily }, revision: nightly.revision },
    });
    yield* theirs(stage, url, keep(7), Backups.BackupPolicy);
    const read = reading(
      stage,
      `/v1/orgs/${stage.org}/backup-policies`,
      Backups.BackupPolicyList,
      (list) => list.policies.filter((policy) => policy.id === nightly.id),
    );
    return { read, url, request: keep(3), code: "stale_revision" } satisfies Stale;
  }),
  "storage.updateManagedFile": Effect.fn("Preconditions.staleUpdateManagedFile")(function* (
    stage: Stage,
  ) {
    const { url, revision, read } = yield* managedFile(stage, "/data/motd-update.txt");
    const request: Request = { method: "PATCH", json: { content: "mine", revision } };
    return { read, url, request, code: "stale_revision" } satisfies Stale;
  }),
  "storage.deleteManagedFile": Effect.fn("Preconditions.staleDeleteManagedFile")(function* (
    stage: Stage,
  ) {
    const { url, revision, read } = yield* managedFile(stage, "/data/motd-delete.txt");
    return {
      read,
      url: `${url}?revision=${revision}`,
      request: { method: "DELETE" },
      code: "stale_revision",
    } satisfies Stale;
  }),
  "storage.setKeyPatch": Effect.fn("Preconditions.staleSetKeyPatch")(function* (stage: Stage) {
    const { put, patches, revision, read } = yield* keyPatch(stage, "/data/server-set.properties");
    const twice = yield* refused(sendAs(stage, patches, put("mine", null)), 409);
    assert.strictEqual(twice.code, "key_patch_conflict");
    return {
      read,
      url: patches,
      request: put("mine", revision),
      code: "key_patch_conflict",
    } satisfies Stale;
  }),
  "storage.deleteKeyPatch": Effect.fn("Preconditions.staleDeleteKeyPatch")(function* (
    stage: Stage,
  ) {
    const { patches, target, revision, read } = yield* keyPatch(
      stage,
      "/data/server-delete.properties",
    );
    return {
      read,
      url: `${patches}?target=${encodeURIComponent(target)}&revision=${revision}`,
      request: { method: "DELETE" },
      code: "key_patch_conflict",
    } satisfies Stale;
  }),
  "gateway.updateIntegration": Effect.fn("Preconditions.staleUpdateIntegration")(function* (
    stage: Stage,
  ) {
    const base = `/v1/orgs/${stage.org}/integrations`;
    const made = yield* theirs(
      stage,
      base,
      {
        method: "POST",
        json: {
          name: "dns",
          kind: "cloudflare",
          address: "example.com",
          credential: "cf-token-0123456789",
        },
      },
      Gateway.Integration,
    );
    const url = `${base}/${made.id}`;
    const rename = (name: string): Request => ({
      method: "PATCH",
      json: { revision: made.revision, name },
    });
    yield* theirs(stage, url, rename("theirs"), Gateway.Integration);
    const read = reading(stage, base, Gateway.IntegrationList, (list) =>
      list.integrations.map((one) => one.name),
    );
    return { read, url, request: rename("mine"), code: "stale_revision" } satisfies Stale;
  }),
  "files.writeFile": Effect.fn("Preconditions.staleWriteFile")(function* (stage: Stage) {
    const save = (query: string, headers: Readonly<Record<string, string>>) => ({
      url: `${stage.unit}/files/content?path=/data/a.txt${query}`,
      request: { method: "PUT", bytes: encoder.encode("mine"), headers } satisfies Request,
    });
    const send = (sent: ReturnType<typeof save>) => sendAs(stage, sent.url, sent.request);
    // Saying neither way is refused before anything is written.
    const unsaid = yield* refused(send(save("", {})), 422);
    assert.strictEqual(unsaid.code, "version_required");
    // A file someone else made after the person's listing is not replaced by a new one.
    yield* writeOver(stage, "/data/a.txt", "read");
    const created = yield* refused(send(save("&createOnly=true", {})), 409);
    assert.strictEqual(created.code, "already_exists");
    const read = yield* readFile(stage, "/data/a.txt");
    yield* writeOver(stage, "/data/a.txt", "theirs");
    return {
      read: readFile(stage, "/data/a.txt"),
      ...save("", { "if-match": read.version }),
      code: "stale_revision",
    } satisfies Stale;
  }),
  "files.createUpload": Effect.fn("Preconditions.staleCreateUpload")(function* (stage: Stage) {
    const url = `${stage.unit}/uploads`;
    const start = (ifMatch: string | null): Request => ({
      method: "POST",
      json: { path: "/data/a.bin", totalBytes: 4, ifMatch },
    });
    yield* writeOver(stage, "/data/a.bin", "read");
    const created = yield* refused(sendAs(stage, url, start(null)), 409);
    assert.strictEqual(created.code, "already_exists");
    const read = yield* readFile(stage, "/data/a.bin");
    yield* writeOver(stage, "/data/a.bin", "theirs");
    return {
      read: readFile(stage, "/data/a.bin"),
      url,
      request: start(read.version),
      code: "stale_revision",
    } satisfies Stale;
  }),
  "files.compressArchive": Effect.fn("Preconditions.staleCompressArchive")(function* (
    stage: Stage,
  ) {
    yield* writeOver(stage, "/data/server.properties", "motd=hi");
    // The person listed `/data` before anything was at the archive's name.
    yield* writeOver(stage, "/data/world.tar.gz", "theirs");
    return {
      read: readFile(stage, "/data/world.tar.gz"),
      url: `${stage.unit}/files/compress`,
      request: {
        method: "POST",
        json: { source: "/data/server.properties", archive: "/data/world.tar.gz", replace: false },
      },
      code: "already_exists",
    } satisfies Stale;
  }),
  "files.extractArchive": Effect.fn("Preconditions.staleExtractArchive")(function* (stage: Stage) {
    yield* writeOver(stage, "/data/world.tar", "an archive holding server.properties");
    // The person listed `/data` before anything was at the archive's entry's name.
    yield* writeOver(stage, "/data/server.properties", "theirs");
    return {
      read: readFile(stage, "/data/server.properties"),
      url: `${stage.unit}/files/extract`,
      request: {
        method: "POST",
        json: { archive: "/data/world.tar", into: "/data", replace: false },
      },
      code: "already_exists",
    } satisfies Stale;
  }),
  "gateway.setOrgDomainVerification": Effect.fn("Preconditions.staleOrgDomainVerification")(
    function* (stage: Stage) {
      const url = `/v1/orgs/${stage.org}/domain-verification`;
      const read = reading(stage, url, Gateway.OrgDomainVerification, (verification) => ({
        approvedDomains: verification.approvedDomains,
        revision: verification.revision,
      }));
      const { revision } = yield* read;
      const save = (approvedDomains: ReadonlyArray<string>): Request => ({
        method: "PUT",
        json: { approvedDomains, revision },
      });
      yield* theirs(stage, url, save(["example.com"]), Gateway.OrgDomainVerification);
      return { read, url, request: save([]), code: "stale_revision" } satisfies Stale;
    },
  ),
  "gateway.updateDomainSettings": Effect.fn("Preconditions.staleUpdateDomainSettings")(function* (
    stage: Stage,
  ) {
    const url = "/v1/node/gateway/domains";
    const read = reading(stage, url, Gateway.DomainSettings, (settings) => settings);
    const { revision } = yield* read;
    const save = (dnsResolvers: ReadonlyArray<string>): Request => ({
      method: "PUT",
      json: { dnsResolvers, revision },
    });
    yield* theirs(stage, url, save(["9.9.9.9"]), Gateway.DomainSettings);
    return { read, url, request: save(["8.8.4.4"]), code: "stale_revision" } satisfies Stale;
  }),
  "system.updateBuildSettings": Effect.fn("Preconditions.staleUpdateBuildSettings")(function* (
    stage: Stage,
  ) {
    const url = "/v1/system/builds";
    const read = reading(stage, url, System.RevisedBuildSettings, (settings) => settings);
    const before = yield* read;
    const save = (timeoutMinutes: number): Request => ({
      method: "PUT",
      json: { ...before, timeoutMinutes },
    });
    yield* theirs(stage, url, save(10), System.RevisedBuildSettings);
    return { read, url, request: save(20), code: "stale_revision" } satisfies Stale;
  }),
  "system.updateDockerHubCredential": Effect.fn("Preconditions.staleUpdateDockerHub")(function* (
    stage: Stage,
  ) {
    const url = "/v1/system/registry/docker-hub";
    const read = reading(stage, url, System.DockerHubCredential, (account) => account);
    const before = yield* read;
    const save = (username: string): Request => ({
      method: "PUT",
      json: { revision: before.revision, username, credential: "token" },
    });
    yield* theirs(stage, url, save("theirs"), System.DockerHubCredential);
    return { read, url, request: save("mine"), code: "stale_revision" } satisfies Stale;
  }),
  "system.updateStartSettings": Effect.fn("Preconditions.staleUpdateStartSettings")(function* (
    stage: Stage,
  ) {
    const url = "/v1/system/starts";
    const read = reading(stage, url, System.RevisedStartSettings, (settings) => settings);
    const before = yield* read;
    const save = (maxConcurrentStarts: number): Request => ({
      method: "PUT",
      json: { ...before, maxConcurrentStarts },
    });
    yield* theirs(stage, url, save(2), System.RevisedStartSettings);
    return { read, url, request: save(8), code: "stale_revision" } satisfies Stale;
  }),
};

/** `json` without the field `path` names (`a`, `a.b`, `a[].b`), in every item of a list on the way. */
const withoutField = (json: unknown, path: ReadonlyArray<string>): unknown => {
  const [head, ...rest] = path;
  if (head === undefined || !isJson(json)) return json;
  const many = head.endsWith("[]");
  const name = many ? head.slice(0, -2) : head;
  if (rest.length === 0)
    return Object.fromEntries(Object.entries(json).filter(([key]) => key !== name));
  const inner = json[name];
  return {
    ...json,
    [name]:
      many && Array.isArray(inner)
        ? inner.map((item: unknown) => withoutField(item, rest))
        : withoutField(inner, rest),
  };
};

/** The person's write with the base at `place` (`body.`, `query.` or `header.`) left out. */
const withoutBase = (stale: Stale, place: string): Stale => {
  const [where = "", ...path] = place.split(".");
  if (where === "query") {
    const url = new URL(stale.url, "http://node");
    url.searchParams.delete(path.join("."));
    return { ...stale, url: `${url.pathname}${url.search}` };
  }
  if (where === "header") {
    const name = path.join(".");
    const headers = Object.fromEntries(
      Object.entries(stale.request.headers ?? {}).filter(([key]) => key !== name),
    );
    return { ...stale, request: { ...stale.request, headers } };
  }
  return { ...stale, request: { ...stale.request, json: withoutField(stale.request.json, path) } };
};

/** Every helper container succeeds, but an extraction not asked to replace over what is there. */
const helpers: TestLifecycle.Helpers = (body) =>
  Effect.succeed(
    Option.getOrElse(FakeHelpers.refusesReplacing(body), () => ({ exitCode: 0, logs: "" })),
  );

const staged = Effect.fn("Preconditions.staged")(function* (world: TestLifecycle.World) {
  const { send } = yield* harness;
  const cookie = yield* signIn(send);
  const { project, first } = yield* seed(send, cookie, world.org);
  const volume = yield* makeVolume(send, cookie, project.id, "data");
  yield* TestLifecycle.prepare(world.admin, volume.id);
  yield* TestLifecycle.mount(first.id, volume.id, "/data");
  return {
    send,
    cookie,
    org: world.org,
    project,
    unit: `/v1/units/${first.id}`,
    volume: `/v1/volumes/${volume.id}`,
  } satisfies Stage;
});

describe("what every change is based on", () => {
  it("lists every mutating endpoint, and only those", () => {
    assert.deepStrictEqual(
      operations.map(({ id }) => id).toSorted(),
      Object.keys(TABLE).toSorted(),
    );
  });

  it("requires each base in the request schema, and lists optional ones as such", () => {
    for (const { id, operation } of operations) {
      const listed = TABLE[id];
      if (listed === undefined) continue;
      for (const field of fieldsListed(listed)) {
        const presence = presenceOf(operation, field);
        assert.notStrictEqual(presence, "missing", `${id} names ${field}, which its request lacks`);
        const expected = "base" in listed ? "required" : "optional";
        assert.strictEqual(presence, expected, `${id} lists ${field} as ${expected}`);
      }
    }
  });

  it("lists every revision an endpoint takes, so none claims it needs nothing", () => {
    for (const { id, operation } of operations) {
      const listed = TABLE[id];
      const unlisted = placesOf(operation).filter(
        (place) =>
          /(^|\.)revision$/u.test(place) &&
          (listed === undefined || !fieldsListed(listed).includes(place)),
      );
      assert.deepStrictEqual(unlisted, [], `${id} takes a revision: list it`);
    }
  });

  it("has a stale case for every endpoint with a base, and only those", () => {
    const based = Object.entries(TABLE).flatMap(([id, listed]) =>
      "base" in listed || "oneOf" in listed ? [id] : [],
    );
    assert.deepStrictEqual(Object.keys(STALE).toSorted(), based.toSorted());
  });
});

layer(TestStore.platform, { buildPerTest: true })("a write based on what changed since", (it) => {
  it.effect(
    "refuses every mutating endpoint with a base when stale or missing its base, changing nothing",
    () =>
      TestLifecycle.world(
        (world) =>
          Effect.gen(function* () {
            const stage = yield* staged(world);
            for (const [id, make] of Object.entries(STALE)) {
              const stale = yield* make(stage);
              const before = yield* stale.read;
              // A change done as an operation is refused as that operation ends.
              const sent = yield* sendAs(stage, stale.url, stale.request);
              const refusal =
                sent.status === 202
                  ? yield* refusedLater(stage.send, stage.cookie, Effect.succeed(sent))
                  : yield* refused(Effect.succeed(sent), 409);
              assert.deepInclude(refusal, { code: stale.code }, id);
              const after = yield* stale.read;
              assert.deepStrictEqual(after, before, id);

              const listed = TABLE[id];
              if (listed !== undefined && "base" in listed) {
                for (const place of listed.base) {
                  const bare = withoutBase(stale, place);
                  const sent = yield* sendAs(stage, bare.url, bare.request);
                  assert.strictEqual(
                    sent.status,
                    400,
                    `${id} answers ${sent.status} without ${place}`,
                  );
                  const unchanged = yield* stale.read;
                  assert.deepStrictEqual(unchanged, before, `${id} without ${place}`);
                }
              }
            }
          }),
        { helpers },
      ),
  );
});
