import { Access, Backups, Catalog, Gateway, type Ids, Pairings, System } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { NOWHERE } from "#access/TestAccess.ts";
import * as TestBuilds from "#builds/TestBuilds.ts";
import * as TestStore from "#store/TestStore.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import { REQUEST_ID_POLICIES } from "./RequestResourceReferences.ts";
import { operations } from "./TestContract.ts";
import {
  answers,
  answerText,
  asUnit,
  bodyAs,
  Created,
  elsewhere,
  headerLines,
  inviteBob,
  makeVolume,
  PASSWORD,
  type Request,
  seed,
  type Send,
  signIn,
  withApi,
} from "./TestHttp.ts";

/** Every operation whose body or query names an id, with each field that does. */
const contractFields = () => {
  const found: Record<string, ReadonlyArray<string>> = {};
  for (const { id, fields } of operations) {
    const paths = fields.flatMap(({ path, isId }) =>
      isId && (path.startsWith("body.") || path.startsWith("query.")) ? [path] : [],
    );
    if (paths.length > 0) found[id] = [...new Set(paths)].toSorted();
  }
  return found;
};

const Order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ── a node with one of each kind in two organisations ───────────────────────────────────────

/** Org A, where Bob is Owner, and Org B, where he holds nothing: one of each kind in both. */
const fixture = Effect.fn("NamedIds.fixture")(function* (send: Send, org: Ids.OrgId) {
  const admin = yield* signIn(send);
  const post = (route: string, json: unknown) => send.post(route, admin, json);
  const seeded = yield* seed(send, admin, org);
  const theirs = yield* elsewhere(send, admin);
  const appIn = (project: string) =>
    post(`/v1/projects/${project}/units`, { name: "app", kind: "app" }).pipe(asUnit);
  const portOf = (unit: string) =>
    post(`/v1/units/${unit}/ports`, { containerPort: 8080, protocol: "tcp", http: true }).pipe(
      bodyAs(Catalog.UnitPort),
    );
  const policyOf = (owner: string, name: string) =>
    post(`/v1/orgs/${owner}/backup-policies`, {
      name,
      tiers: { daily: 7 },
      destination: { kind: "local" },
    }).pipe(bodyAs(Backups.BackupPolicy));
  const integrationOf = (owner: string) =>
    post(`/v1/orgs/${owner}/integrations`, {
      name: "dns",
      kind: "cloudflare",
      address: "example.com",
      credential: "cf-token-0123456789abcdef",
    }).pipe(bodyAs(Gateway.Integration));
  const app = yield* appIn(seeded.project.id);
  const volume = yield* makeVolume(send, admin, seeded.project.id, "ours");
  const theirVolume = yield* makeVolume(send, admin, theirs.project.id, "theirs");
  const port = yield* portOf(app.id);
  const domain = yield* post(`/v1/units/${app.id}/domains`, {
    portId: port.id,
    hostname: "play.example.com",
  }).pipe(bodyAs(Gateway.Domain));
  const a = {
    org,
    project: seeded.project.id,
    unit: app.id,
    sibling: seeded.first.id,
    volume: volume.id,
    port: port.id,
    domain: domain.id,
    policy: (yield* policyOf(org, "nightly")).id,
    spare: (yield* policyOf(org, "weekly")).id,
    integration: (yield* integrationOf(org)).id,
    build: yield* TestBuilds.built(seeded.project.id, "succeeded"),
    revision: app.revision,
    backup: yield* TestLifecycle.backedUp(volume.id),
  };
  const foreignPolicy = yield* policyOf(theirs.org.id, "nightly");
  const foreignRole = yield* post(`/v1/orgs/${theirs.org.id}/roles`, {
    name: "Theirs",
    permissions: [],
  }).pipe(bodyAs(Access.Role));
  const erin = yield* post("/v1/people", { username: "erin", password: PASSWORD }).pipe(
    bodyAs(System.Person),
  );
  yield* answers(
    post("/v1/memberships", {
      personId: erin.id,
      scope: Access.orgScope(theirs.org.id),
      roleId: Access.VIEWER_ROLE_ID,
    }),
    201,
  );
  const b = {
    org: theirs.org.id,
    orgScope: Access.orgScope(theirs.org.id),
    unitScope: Access.unitScope(theirs.unit.id),
    project: theirs.project.id,
    role: foreignRole.id,
    person: erin.id,
    sibling: theirs.unit.id,
    volume: theirVolume.id,
    port: (yield* portOf(theirs.unit.id)).id,
    policy: foreignPolicy.id,
    spare: foreignPolicy.id,
    integration: (yield* integrationOf(theirs.org.id)).id,
    build: yield* TestBuilds.built(theirs.project.id),
    backup: yield* TestLifecycle.backedUp(theirVolume.id),
  };
  yield* inviteBob(send, admin, Access.orgScope(a.org), Access.OWNER_ROLE_ID);
  const bob = yield* signIn(send, "bob");
  const token = yield* send
    .post("/v1/me/tokens", bob, {
      expiresAt: null,
      name: "agent",
      grants: [{ scope: `org:${org}`, roleId: Access.VIEWER_ROLE_ID }],
    })
    .pipe(bodyAs(Created));
  // Owner of the app server alone: it reaches the project's volumes, and may not change them.
  const carol = yield* post("/v1/people", { username: "carol", password: PASSWORD }).pipe(
    bodyAs(System.Person),
  );
  const held = yield* post("/v1/memberships", {
    personId: carol.id,
    scope: Access.unitScope(app.id),
    roleId: Access.OWNER_ROLE_ID,
  }).pipe(bodyAs(Access.Membership));
  const unitOwner = yield* signIn(send, "carol");
  const pairing = yield* send("/v1/auth/pairings", {
    method: "POST",
    json: { name: "agent" },
  }).pipe(bodyAs(Pairings.PairingStarted));
  // Holds Org A with nothing but the floor: reaches all of it, reads no build or integration.
  const observerRole = yield* post(`/v1/orgs/${org}/roles`, {
    name: "Observer",
    permissions: [],
  }).pipe(bodyAs(Access.Role));
  const dave = yield* post("/v1/people", { username: "dave", password: PASSWORD }).pipe(
    bodyAs(System.Person),
  );
  yield* answers(
    post("/v1/memberships", {
      personId: dave.id,
      scope: Access.orgScope(a.org),
      roleId: observerRole.id,
    }),
    201,
  );
  const observer = yield* signIn(send, "dave");
  const ours = {
    ...a,
    orgScope: Access.orgScope(org),
    unitScope: Access.unitScope(app.id),
    role: observerRole.id,
    person: carol.id,
    membership: held.id,
    token: token.token.id,
    pairing: pairing.code,
  };
  return { a: ours, b, bob, agent: token.secret, unitOwner, observer };
});

type Fixture = Effect.Success<ReturnType<typeof fixture>>;
type Ours = Fixture["a"];
type Theirs = Fixture["b"];

interface Row {
  readonly operation: keyof typeof REQUEST_ID_POLICIES;
  readonly field: string;
  /** Which fixture id to substitute in the request, in our org or theirs. */
  readonly id: keyof Theirs;
  readonly call: (a: Ours, id: string) => readonly [route: string, request: Request];
  /** An observer reaches the org, but this kind of resource must still look absent. */
  readonly hidden?: boolean;
  /** A caller who can see this id but can't use it. The engine check must come after the 403. */
  readonly forbidden: "agent" | "unitOwner" | null;
}

const unitRows = (
  field: string,
  id: keyof Theirs,
  edit: (id: string) => object,
): ReadonlyArray<Row> => {
  const common = { field, id, hidden: id === "build" };
  return [
    {
      ...common,
      operation: "catalog.createUnit",
      call: (a, value) => [
        `/v1/projects/${a.project}/units`,
        { method: "POST", json: { name: "made", kind: "app", ...edit(value) } },
      ],
      forbidden: "agent",
    },
    {
      ...common,
      operation: "catalog.updateUnit",
      call: (a, value) => [
        `/v1/units/${a.unit}`,
        { method: "PATCH", json: { revision: a.revision, ...edit(value) } },
      ],
      forbidden: id === "volume" ? "unitOwner" : "agent",
    },
  ];
};

const domainRows = (
  field: string,
  id: "port" | "integration",
  edit: (id: string) => object,
): ReadonlyArray<Row> => [
  {
    operation: "gateway.claimDomain",
    field,
    id,
    call: (a, value) => [
      `/v1/units/${a.unit}/domains`,
      { method: "POST", json: { portId: a.port, hostname: "lobby.example.com", ...edit(value) } },
    ],
    forbidden: "agent",
  },
  {
    operation: "gateway.updateDomain",
    field,
    id,
    call: (a, value) => [
      `/v1/units/${a.unit}/domains/${a.domain}`,
      { method: "PATCH", json: edit(value) },
    ],
    forbidden: "agent",
  },
];

const destination = (integrationId: string) => ({
  kind: "s3",
  integrationId,
  bucket: "b",
  region: "eu",
  prefix: "",
});

const DEPLOYED = { kind: "git", repository: TestBuilds.REPOSITORY, ref: "main" };

const ROWS: ReadonlyArray<Row> = [
  ...unitRows("body.process.buildId", "build", (buildId) => ({ process: { buildId } })),
  ...unitRows("body.mounts[].volumeId", "volume", (volumeId) => ({
    mounts: [{ volumeId, target: "/data" }],
  })),
  ...unitRows("body.startsAfter[]", "sibling", (id) => ({ startsAfter: [id] })),
  {
    operation: "storage.setVolumeBackupPolicy",
    field: "body.backupPolicyId",
    id: "policy",
    call: (a, backupPolicyId) => [
      `/v1/volumes/${a.volume}/backup-policy`,
      { method: "PUT", json: { backupPolicyId, revision: 1 } },
    ],
    forbidden: "agent",
  },
  {
    operation: "gateway.claimDomain",
    field: "body.portId",
    id: "port",
    call: (a, portId) => [
      `/v1/units/${a.unit}/domains`,
      { method: "POST", json: { portId, hostname: "lobby.example.com" } },
    ],
    forbidden: "agent",
  },
  ...domainRows("body.dnsIntegrationId", "integration", (dnsIntegrationId) => ({
    dnsIntegrationId,
  })),
  ...domainRows("body.routes[].portId", "port", (portId) => ({
    routes: [{ path: "/api/*", portId, stripPrefix: false }],
  })),
  {
    operation: "backups.createBackupPolicy",
    field: "body.destination.integrationId",
    id: "integration",
    call: (a, id) => [
      `/v1/orgs/${a.org}/backup-policies`,
      {
        method: "POST",
        json: { name: "remote", tiers: { daily: 1 }, destination: destination(id) },
      },
    ],
    forbidden: "agent",
  },
  {
    operation: "backups.updateBackupPolicy",
    field: "body.destination.integrationId",
    id: "integration",
    call: (a, id) => [
      `/v1/backup-policies/${a.policy}`,
      { method: "PATCH", json: { revision: 1, destination: destination(id) } },
    ],
    forbidden: "agent",
  },
  {
    operation: "backups.deleteBackupPolicy",
    field: "query.replacement",
    id: "spare",
    call: (a, id) => [`/v1/backup-policies/${a.policy}?replacement=${id}`, { method: "DELETE" }],
    forbidden: "agent",
  },
  {
    operation: "builds.createBuild",
    field: "body.integrationId",
    id: "integration",
    call: (a, integrationId) => [
      `/v1/projects/${a.project}/builds`,
      { method: "POST", json: { repository: TestBuilds.REPOSITORY, ref: "main", integrationId } },
    ],
    forbidden: null,
  },
  {
    operation: "builds.createBuild",
    field: "body.argsFrom",
    id: "build",
    call: (a, argsFrom) => [
      `/v1/projects/${a.project}/builds`,
      { method: "POST", json: { repository: TestBuilds.REPOSITORY, ref: "main", argsFrom } },
    ],
    hidden: true,
    forbidden: null,
  },
  {
    operation: "runtime.deployUnit",
    field: "body.source.integrationId",
    id: "integration",
    call: (a, integrationId) => [
      `/v1/units/${a.unit}/actions/deploy`,
      {
        method: "POST",
        json: { source: { ...DEPLOYED, integrationId } },
      },
    ],
    forbidden: null,
  },
  {
    // The backup its route names, restored into a volume Bob may restore into.
    operation: "backups.restoreBackup",
    field: "path.backupId",
    id: "backup",
    call: (a, id) => [
      `/v1/backups/${id}/restore`,
      { method: "POST", json: { volumeId: a.volume } },
    ],
    forbidden: "agent",
  },
];

type Json = (a: Ours, id: string) => unknown;

/**
 * Rows of `operation`, sent as `method` to `route`, naming another organisation's `id` in a field
 * the authorizer weighs as one of its targets while the rest names Bob's own organisation: it must
 * answer as one that never was.
 */
const on =
  (
    operation: keyof typeof REQUEST_ID_POLICIES,
    method: NonNullable<Request["method"]>,
    route: (a: Ours, id: string) => string,
  ) =>
  (field: string, id: keyof Theirs, json: Json): Row => ({
    operation,
    field,
    id,
    call: (a, value) => [
      route(a, value),
      method === "GET" ? { method } : { method, json: json(a, value) },
    ],
    forbidden: null,
  });

const viewer = Access.VIEWER_ROLE_ID;
const orgOf = (a: Ours) => Access.orgScope(a.org);
const token = { name: "agent", expiresAt: null };
type Grant = { readonly scope: string; readonly roleId: string };

/** Each way a token's grants name a place or a role, as `wrap` puts them in the request. */
const grants = (
  row: ReturnType<typeof on>,
  prefix: string,
  wrap: (a: Ours, given: ReadonlyArray<Grant>) => unknown,
) => [
  row(`${prefix}grants[].scope`, "orgScope", (a, scope) => wrap(a, [{ scope, roleId: viewer }])),
  row(`${prefix}grants[].roleId`, "role", (a, roleId) => wrap(a, [{ scope: orgOf(a), roleId }])),
];

const granting = on("access.grantMembership", "POST", () => "/v1/memberships");
const grant = (a: Ours) => ({ personId: a.person, scope: orgOf(a), roleId: viewer });
const moving = on("access.updateMembership", "PATCH", (a) => `/v1/memberships/${a.membership}`);
const inviting = on("access.createInvite", "POST", () => "/v1/invites");
const invited = (a: Ours) => ({ scope: orgOf(a), roleId: viewer });
const pinning = on("auth.updatePin", "PUT", () => "/v1/me/pins");
const sharing = on("access.createShare", "POST", () => "/v1/shares");
const checking = on("access.check", "POST", () => "/v1/checks");
/** `/v1/checks` asking `action` on `targets`: unseen targets are denied as missing ones. */
const check = (
  field: string,
  id: keyof Theirs,
  action: string,
  targets: (a: Ours, id: string) => object,
) =>
  checking(`body.checks[].targets.${field}`, id, (a, value) => ({
    checks: [{ action, targets: targets(a, value) }],
  }));

const TARGETS: ReadonlyArray<Row> = [
  granting("body.personId", "person", (a, personId) => ({ ...grant(a), personId })),
  granting("body.scope", "orgScope", (a, scope) => ({ ...grant(a), scope })),
  granting("body.roleId", "role", (a, roleId) => ({ ...grant(a), roleId })),
  moving("body.scope", "orgScope", (_, scope) => ({ scope })),
  moving("body.roleId", "role", (_, roleId) => ({ roleId })),
  inviting("body.scope", "orgScope", (a, scope) => ({ ...invited(a), scope })),
  inviting("body.additionalScopes[]", "unitScope", (a, scope) => ({
    ...invited(a),
    scope: Access.projectScope(a.project),
    additionalScopes: [scope],
  })),
  inviting("body.roleId", "role", (a, roleId) => ({ ...invited(a), roleId })),
  ...grants(
    on("auth.approvePairing", "POST", () => "/v1/me/pairings/approve"),
    "body.token.",
    (a, given) => ({
      code: a.pairing,
      token: { ...token, grants: given },
    }),
  ),
  ...grants(
    on("access.mintToken", "POST", () => "/v1/me/tokens"),
    "body.",
    (_, given) => ({ ...token, grants: given }),
  ),
  ...grants(
    on("access.updateToken", "PATCH", (a) => `/v1/me/tokens/${a.token}`),
    "body.",
    (_, given) => ({ grants: given }),
  ),
  pinning("body.pin.projectId", "project", (_, projectId) => ({
    pin: { projectId },
    pinned: true,
  })),
  pinning("body.pin.unitId", "sibling", (_, unitId) => ({
    pin: { unitId, path: "/data/x" },
    pinned: true,
  })),
  sharing("body.scope", "unitScope", (a, scope) => ({ scope, receivingOrgId: a.org })),
  sharing("body.receivingOrgId", "org", (a, receivingOrgId) => ({
    scope: Access.unitScope(a.unit),
    receivingOrgId,
  })),
  check("org", "org", "org.read", (_, org) => ({ org })),
  check("project", "project", "build.list", (_, project) => ({ project })),
  check("unit", "sibling", "power.read", (_, unit) => ({ unit })),
  check("volume", "volume", "volume.read", (_, volume) => ({ volume })),
  check("scope", "orgScope", "config.read", (_, scope) => ({ scope })),
  check("origin", "orgScope", "member.update", (a, origin) => ({ resource: a.membership, origin })),
  check("role", "role", "member.grant", (a, role) => ({
    scope: orgOf(a),
    role,
    resource: a.person,
  })),
  check("resource", "person", "member.grant", (a, resource) => ({
    scope: orgOf(a),
    role: viewer,
    resource,
  })),
  check("grants[].scope", "orgScope", "token.mint", (_, scope) => ({
    grants: [{ scope, roleId: viewer }],
  })),
  check("grants[].roleId", "role", "token.mint", (a, roleId) => ({
    grants: [{ scope: orgOf(a), roleId }],
  })),
  on("catalog.listRecipes", "GET", (_, org) => `/v1/recipes?organisationId=${org}`)(
    "query.organisationId",
    "org",
    () => null,
  ),
  on("backups.restoreBackup", "POST", (a) => `/v1/backups/${a.backup}/restore`)(
    "body.volumeId",
    "volume",
    (_, volumeId) => ({ volumeId }),
  ),
  on("mods.changeMods", "POST", (a) => `/v1/units/${a.unit}/mods/changes`)(
    "body.volumeId",
    "volume",
    (_, volumeId) => ({ action: "remove", volumeId, path: "x.jar", sha256: "0".repeat(64) }),
  ),
];

const absentLike = (id: string) => `${id.slice(0, id.lastIndexOf("_"))}_${NOWHERE}`;

/** What `cookie`'s person learns from naming `id`: status, whole body and headers, that id masked. */
const learned = Effect.fn("NamedIds.learned")(function* (
  send: Send,
  fixture: Fixture,
  row: Row,
  id: string,
  cookie = fixture.bob,
) {
  const [route, request] = row.call(fixture.a, id);
  const sent = yield* send(route, { ...request, cookie });
  const text = yield* answerText(sent.json);
  return `${sent.status} ${text}\n${headerLines(sent)}`.replaceAll(id, "<id>");
});

/** Each row whose foreign and absent answers differ, or whose usable answer is not designed. */
const leaks = Effect.fn("NamedIds.leaks")(function* (send: Send, fixture: Fixture, engine: string) {
  const found: Array<string> = [];
  for (const row of [...ROWS, ...TARGETS]) {
    const foreign = fixture.b[row.id];
    const seenForeign = yield* learned(send, fixture, row, foreign);
    const seenAbsent = yield* learned(send, fixture, row, absentLike(foreign));
    if (seenForeign !== seenAbsent) {
      found.push(`${row.operation} ${row.field} (${engine}): ${seenForeign} | ${seenAbsent}`);
    }
    if (row.hidden === true) {
      const ours = fixture.a[row.id];
      const seenOurs = yield* learned(send, fixture, row, ours, fixture.observer);
      const seenNone = yield* learned(send, fixture, row, absentLike(ours), fixture.observer);
      if (seenOurs !== seenNone) {
        found.push(
          `${row.operation} ${row.field} (${engine}) as observer: ${seenOurs} | ${seenNone}`,
        );
      }
    }
    if (row.forbidden === null) continue;
    const [route, request] = row.call(fixture.a, fixture.a[row.id]);
    const credential =
      row.forbidden === "agent" ? { bearer: fixture.agent } : { cookie: fixture.unitOwner };
    const sent = yield* send(route, { ...request, ...credential });
    if (sent.status !== 403) {
      const text = yield* answerText(sent.json);
      found.push(`${row.operation} ${row.field} (${engine}) as ${row.forbidden}: ${text}`);
    }
  }
  return found;
});

layer(TestStore.platform, { buildPerTest: true })("api/NamedIds", (it) => {
  it("lists every id field the contract's requests carry, and only those", () => {
    const listed = Object.fromEntries(
      Object.entries(REQUEST_ID_POLICIES).map(([operation, fields]) => [
        operation,
        Arr.sort(Object.keys(fields), Order),
      ]),
    );
    assert.deepStrictEqual(listed, contractFields());
  });

  it("probes every id a request names beside its route that an organisation owns", () => {
    const probed = Arr.dedupe(
      Arr.map([...ROWS, ...TARGETS], (row) => `${row.operation} ${row.field}`),
    );
    // A filter lists only what the caller reads, and is probed in Permissions.test.ts.
    const declared = Arr.flatMap(Object.entries(REQUEST_ID_POLICIES), ([operation, fields]) =>
      Arr.flatMap(Object.entries(fields), ([field, policy]) =>
        typeof policy === "string" && policy !== "shared" && policy !== "target"
          ? []
          : [`${operation} ${field}`],
      ),
    );
    assert.deepStrictEqual(
      Arr.sort(
        Arr.filter(probed, (key) => !key.endsWith("path.backupId")),
        Order,
      ),
      Arr.sort(declared, Order),
    );
  });

  it.effect(
    "answers another organisation's id exactly as one that never existed, engine up or down",
    withApi(function* ({ send }, { org }) {
      const named = yield* fixture(send, org);
      const up = yield* leaks(send, named, "engine up");
      yield* TestLifecycle.engineDown;
      const down = yield* leaks(send, named, "engine down");
      assert.deepStrictEqual([...up, ...down], []);
    }),
  );
});
