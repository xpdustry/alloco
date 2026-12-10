import { Access, Api, Backups, Catalog, Gateway, Ids, System } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { OpenApi } from "effect/http-api";
import * as Predicate from "effect/Predicate";

import { NOWHERE } from "#access/TestAccess.ts";
import * as TestBuilds from "#builds/TestBuilds.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import { NAMED } from "./Named.ts";
import {
  answers,
  answerText,
  as,
  asUnit,
  Created,
  elsewhere,
  inviteBob,
  harness,
  makeVolume,
  PASSWORD,
  type Request,
  seed,
  type Send,
  signIn,
} from "./TestHttp.ts";

// ── the contract's id fields ──────────────────────────────────────────────────────────────────

/** A schema in the OpenAPI document, as far as this walk reads it. */
interface Node {
  readonly $ref?: string;
  readonly anyOf?: ReadonlyArray<Node>;
  readonly oneOf?: ReadonlyArray<Node>;
  readonly allOf?: ReadonlyArray<Node>;
  readonly properties?: Readonly<Record<string, Node>>;
  readonly items?: Node;
  readonly schema?: Node;
  readonly pattern?: string;
}

const ID = /(?:Id|Scope)$/u;

/** Every path in `node` that ends at an id, as `prefix.field`, `[]` for each array item. */
const idFields = (
  schemas: Readonly<Record<string, Node>>,
  node: Node | undefined,
  path: string,
  seen: ReadonlySet<string>,
): ReadonlyArray<string> => {
  if (node === undefined) return [];
  if (node.pattern?.includes(Ids.SUFFIX_PATTERN) === true) return [path];
  if (node.$ref !== undefined) {
    const name = node.$ref.split("/").at(-1) ?? "";
    if (ID.test(name)) return [path];
    return seen.has(name) ? [] : idFields(schemas, schemas[name], path, new Set([...seen, name]));
  }
  return [
    ...Arr.flatMap([...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])], (each) =>
      idFields(schemas, each, path, seen),
    ),
    ...Arr.flatMap(Object.entries(node.properties ?? {}), ([key, field]) =>
      idFields(schemas, field, `${path}.${key}`, seen),
    ),
    ...idFields(schemas, node.items, `${path}[]`, seen),
  ];
};

/** Every operation whose body or query names an id, with each field that does. */
const contractFields = () => {
  const document = OpenApi.fromApi(Api);
  const schemas: Readonly<Record<string, Node>> = document.components.schemas;
  const found: Record<string, ReadonlyArray<string>> = {};
  for (const route of Object.values(document.paths)) {
    for (const operation of Object.values(route)) {
      if (!Predicate.isObject(operation) || !("operationId" in operation)) continue;
      const body: Node | undefined = Reflect.get(
        Reflect.get(Reflect.get(operation, "requestBody") ?? {}, "content") ?? {},
        "application/json",
      )?.schema;
      const parameters: ReadonlyArray<{ readonly in: string; readonly name: string } & Node> =
        Reflect.get(operation, "parameters") ?? [];
      const fields = Arr.dedupe([
        ...idFields(schemas, body, "body", new Set()),
        ...Arr.flatMap(parameters, (parameter) =>
          parameter.in === "query"
            ? idFields(schemas, parameter.schema, `query.${parameter.name}`, new Set())
            : [],
        ),
      ]);
      if (fields.length > 0) found[String(operation.operationId)] = Arr.sort(fields, Order);
    }
  }
  return found;
};

const Order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ── a node with one of each kind in two organisations ───────────────────────────────────────

const decoded =
  <A>(decode: (input: unknown) => Effect.Effect<A>) =>
  (sent: { readonly json: unknown }) =>
    decode(sent.json);

/** Org A, where Bob is Owner, and Org B, where he holds nothing: one of each kind in both. */
const fixture = Effect.fn("NamedIds.fixture")(function* (send: Send, org: Ids.OrgId) {
  const admin = yield* signIn(send);
  const post = (route: string, json: unknown) =>
    send(route, { method: "POST", cookie: admin, json });
  const ours = yield* seed(send, admin, org);
  const theirs = yield* elsewhere(send, admin);
  const appIn = (project: string) =>
    post(`/v1/projects/${project}/units`, { name: "app", kind: "app" }).pipe(
      Effect.flatMap((sent) => asUnit(sent.json)),
    );
  const portOf = (unit: string) =>
    post(`/v1/units/${unit}/ports`, { containerPort: 8080, protocol: "tcp", http: true }).pipe(
      Effect.flatMap(decoded(as(Catalog.UnitPort))),
    );
  const policyOf = (owner: string, name: string) =>
    post(`/v1/orgs/${owner}/backup-policies`, {
      name,
      tiers: { daily: 7 },
      destination: { kind: "local" },
    }).pipe(Effect.flatMap(decoded(as(Backups.BackupPolicy))));
  const integrationOf = (owner: string) =>
    post(`/v1/orgs/${owner}/integrations`, {
      name: "dns",
      kind: "cloudflare",
      address: "example.com",
      credential: "cf-token-0123456789abcdef",
    }).pipe(Effect.flatMap(decoded(as(Gateway.Integration))));
  const app = yield* appIn(ours.project.id);
  const volume = yield* makeVolume(send, admin, ours.project.id, "ours");
  const theirVolume = yield* makeVolume(send, admin, theirs.project.id, "theirs");
  const port = yield* portOf(app.id);
  const domain = yield* post(`/v1/units/${app.id}/domains`, {
    portId: port.id,
    hostname: "play.example.com",
  }).pipe(Effect.flatMap(decoded(as(Gateway.Domain))));
  const a = {
    org,
    project: ours.project.id,
    unit: app.id,
    sibling: ours.first.id,
    volume: volume.id,
    port: port.id,
    domain: domain.id,
    policy: (yield* policyOf(org, "nightly")).id,
    spare: (yield* policyOf(org, "weekly")).id,
    integration: (yield* integrationOf(org)).id,
    build: yield* TestBuilds.built(ours.project.id, "succeeded"),
    revision: app.revision,
    backup: yield* TestLifecycle.backedUp(volume.id),
  };
  const b = {
    unit: theirs.unit.id,
    volume: theirVolume.id,
    port: (yield* portOf(theirs.unit.id)).id,
    policy: (yield* policyOf(theirs.org.id, "nightly")).id,
    integration: (yield* integrationOf(theirs.org.id)).id,
    build: yield* TestBuilds.built(theirs.project.id),
    backup: yield* TestLifecycle.backedUp(theirVolume.id),
  };
  yield* inviteBob(send, admin, Access.orgScope(a.org), Access.OWNER_ROLE_ID);
  const bob = yield* signIn(send, "bob");
  const token = yield* send("/v1/me/tokens", {
    method: "POST",
    cookie: bob,
    json: { name: "agent", grants: [{ scope: `org:${org}`, roleId: Access.VIEWER_ROLE_ID }] },
  }).pipe(Effect.flatMap(decoded(as(Created))));
  // Owner of the app server alone: it reaches the project's volumes, and may not change them.
  const carol = yield* post("/v1/people", { username: "carol", password: PASSWORD }).pipe(
    Effect.flatMap(decoded(as(System.Person))),
  );
  yield* answers(
    post("/v1/memberships", {
      personId: carol.id,
      scope: Access.unitScope(app.id),
      roleId: Access.OWNER_ROLE_ID,
    }),
    201,
  );
  const unitOwner = yield* signIn(send, "carol");
  // Holds Org A with nothing but Power read: reaches all of it, reads no build or integration.
  const observerRole = yield* post(`/v1/orgs/${org}/roles`, {
    name: "Observer",
    levels: {
      console: "none",
      power: "read",
      data: "none",
      config: "none",
      network: "none",
      access: "none",
      node: "none",
    },
  }).pipe(Effect.flatMap(decoded(as(Access.Role))));
  const dave = yield* post("/v1/people", { username: "dave", password: PASSWORD }).pipe(
    Effect.flatMap(decoded(as(System.Person))),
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
  return { a, b, bob, agent: token.secret, unitOwner, observer };
});

type Fixture = Effect.Success<ReturnType<typeof fixture>>;
type Ours = Fixture["a"];
type Theirs = Fixture["b"];

// ── the table ───────────────────────────────────────────────────────────────────────────────

/**
 * Who reaches the id and may not use it, and the refusal the operation designs for them, given
 * before the engine is consulted.
 */
interface Usable {
  readonly who: "agent" | "unitOwner";
  readonly status: number;
}

interface Row {
  readonly operation: keyof typeof NAMED;
  readonly field: string;
  /** The request, as Bob, naming `id` in that field. */
  readonly call: (a: Ours, id: string) => readonly [route: string, request: Request];
  /** Org A's id of that kind, and Org B's. */
  readonly ours: (a: Ours) => string;
  readonly theirs: (b: Theirs) => string;
  readonly usable?: Usable;
  /** A kind a member reaches without reading it: one of Org A's answers them as an absent one. */
  readonly hidden?: true;
}

const body =
  (
    method: NonNullable<Request["method"]>,
    route: (a: Ours) => string,
    json: (id: string, a: Ours) => unknown,
  ) =>
  (a: Ours, id: string) =>
    [route(a), { method, json: json(id, a) }] as const;

/** Bob's Viewer token: refused what Bob may do, before the engine is consulted. */
const REFUSED: Usable = { who: "agent", status: 403 };

const ROWS: ReadonlyArray<Row> = [
  {
    operation: "catalog.createUnit",
    field: "body.process.buildId",
    call: body(
      "POST",
      (a) => `/v1/projects/${a.project}/units`,
      (id) => ({
        name: "made",
        kind: "app",
        process: { buildId: id },
      }),
    ),
    ours: (a) => a.build,
    theirs: (b) => b.build,
    hidden: true,
    usable: REFUSED,
  },
  {
    operation: "catalog.createUnit",
    field: "body.mounts[].volumeId",
    call: body(
      "POST",
      (a) => `/v1/projects/${a.project}/units`,
      (id) => ({
        name: "made",
        kind: "app",
        mounts: [{ volumeId: id, target: "/data" }],
      }),
    ),
    ours: (a) => a.volume,
    theirs: (b) => b.volume,
    usable: REFUSED,
  },
  {
    operation: "catalog.createUnit",
    field: "body.startsAfter[]",
    call: body(
      "POST",
      (a) => `/v1/projects/${a.project}/units`,
      (id) => ({
        name: "made",
        kind: "app",
        startsAfter: [id],
      }),
    ),
    ours: (a) => a.sibling,
    theirs: (b) => b.unit,
    usable: REFUSED,
  },
  {
    operation: "catalog.updateUnit",
    field: "body.process.buildId",
    call: body(
      "PATCH",
      (a) => `/v1/units/${a.unit}`,
      (id, a) => ({ revision: a.revision, process: { buildId: id } }),
    ),
    ours: (a) => a.build,
    theirs: (b) => b.build,
    hidden: true,
    usable: REFUSED,
  },
  {
    operation: "catalog.updateUnit",
    field: "body.mounts[].volumeId",
    call: body(
      "PATCH",
      (a) => `/v1/units/${a.unit}`,
      (id, a) => ({ revision: a.revision, mounts: [{ volumeId: id, target: "/data" }] }),
    ),
    ours: (a) => a.volume,
    theirs: (b) => b.volume,
    usable: { who: "unitOwner", status: 403 },
  },
  {
    operation: "catalog.updateUnit",
    field: "body.startsAfter[]",
    call: body(
      "PATCH",
      (a) => `/v1/units/${a.unit}`,
      (id, a) => ({ revision: a.revision, startsAfter: [id] }),
    ),
    ours: (a) => a.sibling,
    theirs: (b) => b.unit,
    usable: REFUSED,
  },
  {
    operation: "storage.setVolumeBackupPolicy",
    field: "body.backupPolicyId",
    call: body(
      "PUT",
      (a) => `/v1/volumes/${a.volume}/backup-policy`,
      (id) => ({
        backupPolicyId: id,
        revision: 1,
      }),
    ),
    ours: (a) => a.policy,
    theirs: (b) => b.policy,
    usable: REFUSED,
  },
  {
    operation: "gateway.claimDomain",
    field: "body.portId",
    call: body(
      "POST",
      (a) => `/v1/units/${a.unit}/domains`,
      (id) => ({
        portId: id,
        hostname: "lobby.example.com",
      }),
    ),
    ours: (a) => a.port,
    theirs: (b) => b.port,
    usable: REFUSED,
  },
  {
    operation: "gateway.claimDomain",
    field: "body.dnsIntegrationId",
    call: (a, id) => [
      `/v1/units/${a.unit}/domains`,
      {
        method: "POST",
        json: { portId: a.port, hostname: "lobby.example.com", dnsIntegrationId: id },
      },
    ],
    ours: (a) => a.integration,
    theirs: (b) => b.integration,
    usable: REFUSED,
  },
  {
    operation: "gateway.claimDomain",
    field: "body.routes[].portId",
    call: body(
      "POST",
      (a) => `/v1/units/${a.unit}/domains`,
      (id, a) => ({
        portId: a.port,
        hostname: "lobby.example.com",
        routes: [{ path: "/api/*", portId: id, stripPrefix: false }],
      }),
    ),
    ours: (a) => a.port,
    theirs: (b) => b.port,
    usable: REFUSED,
  },
  {
    operation: "gateway.updateDomain",
    field: "body.routes[].portId",
    call: body(
      "PATCH",
      (a) => `/v1/units/${a.unit}/domains/${a.domain}`,
      (id) => ({ routes: [{ path: "/api/*", portId: id, stripPrefix: false }] }),
    ),
    ours: (a) => a.port,
    theirs: (b) => b.port,
    usable: REFUSED,
  },
  {
    operation: "gateway.updateDomain",
    field: "body.dnsIntegrationId",
    call: body(
      "PATCH",
      (a) => `/v1/units/${a.unit}/domains/${a.domain}`,
      (id) => ({
        dnsIntegrationId: id,
      }),
    ),
    ours: (a) => a.integration,
    theirs: (b) => b.integration,
    usable: REFUSED,
  },
  {
    operation: "backups.createBackupPolicy",
    field: "body.destination.integrationId",
    call: body(
      "POST",
      (a) => `/v1/orgs/${a.org}/backup-policies`,
      (id) => ({
        name: "remote",
        tiers: { daily: 1 },
        destination: {
          kind: "s3",
          integrationId: id,
          bucket: "b",
          region: "eu",
          prefix: "",
          addressing: "path",
        },
      }),
    ),
    ours: (a) => a.integration,
    theirs: (b) => b.integration,
    usable: REFUSED,
  },
  {
    operation: "backups.updateBackupPolicy",
    field: "body.destination.integrationId",
    call: body(
      "PATCH",
      (a) => `/v1/backup-policies/${a.policy}`,
      (id) => ({
        revision: 1,
        destination: {
          kind: "s3",
          integrationId: id,
          bucket: "b",
          region: "eu",
          prefix: "",
          addressing: "path",
        },
      }),
    ),
    ours: (a) => a.integration,
    theirs: (b) => b.integration,
    usable: REFUSED,
  },
  {
    operation: "backups.deleteBackupPolicy",
    field: "query.replacement",
    call: (a, id) => [`/v1/backup-policies/${a.policy}?replacement=${id}`, { method: "DELETE" }],
    ours: (a) => a.spare,
    theirs: (b) => b.policy,
    usable: REFUSED,
  },
  {
    operation: "builds.createBuild",
    field: "body.integrationId",
    call: body(
      "POST",
      (a) => `/v1/projects/${a.project}/builds`,
      (id) => ({
        repository: TestBuilds.REPOSITORY,
        ref: "main",
        integrationId: id,
      }),
    ),
    ours: (a) => a.integration,
    theirs: (b) => b.integration,
  },
  {
    operation: "builds.createBuild",
    field: "body.argsFrom",
    call: body(
      "POST",
      (a) => `/v1/projects/${a.project}/builds`,
      (id) => ({ repository: TestBuilds.REPOSITORY, ref: "main", argsFrom: id }),
    ),
    ours: (a) => a.build,
    theirs: (b) => b.build,
    hidden: true,
  },
  {
    // The backup its route names, restored into a volume Bob may restore into.
    operation: "backups.restoreBackup",
    field: "path.backupId",
    call: (a, id) => [
      `/v1/backups/${id}/restore`,
      { method: "POST", json: { volumeId: a.volume } },
    ],
    ours: (a) => a.backup,
    theirs: (b) => b.backup,
    usable: REFUSED,
  },
];

const absentLike = (id: string) => `${id.slice(0, id.lastIndexOf("_"))}_${NOWHERE}`;

/** What `cookie`'s person learns from naming `id`: status and whole body, that id masked. */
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
  return `${sent.status} ${text.replaceAll(id, "<id>")}`;
});

/** Each row whose foreign and absent answers differ, or whose usable answer is not designed. */
const leaks = Effect.fn("NamedIds.leaks")(function* (send: Send, fixture: Fixture, engine: string) {
  const found: Array<string> = [];
  for (const row of ROWS) {
    const foreign = row.theirs(fixture.b);
    const seenForeign = yield* learned(send, fixture, row, foreign);
    const seenAbsent = yield* learned(send, fixture, row, absentLike(foreign));
    if (seenForeign !== seenAbsent) {
      found.push(`${row.operation} ${row.field} (${engine}): ${seenForeign} | ${seenAbsent}`);
    }
    if (row.hidden === true) {
      const ours = row.ours(fixture.a);
      const seenOurs = yield* learned(send, fixture, row, ours, fixture.observer);
      const seenNone = yield* learned(send, fixture, row, absentLike(ours), fixture.observer);
      if (seenOurs !== seenNone) {
        found.push(
          `${row.operation} ${row.field} (${engine}) as observer: ${seenOurs} | ${seenNone}`,
        );
      }
    }
    if (row.usable === undefined) continue;
    const [route, request] = row.call(fixture.a, row.ours(fixture.a));
    const credential =
      row.usable.who === "agent" ? { bearer: fixture.agent } : { cookie: fixture.unitOwner };
    const sent = yield* send(route, { ...request, ...credential });
    if (sent.status !== row.usable.status) {
      const text = yield* answerText(sent.json);
      found.push(`${row.operation} ${row.field} (${engine}) as ${row.usable.who}: ${text}`);
    }
  }
  return found;
});

layer(TestStore.platform, { buildPerTest: true })("api/NamedIds", (it) => {
  it("lists every id field the contract's requests carry, and only those", () => {
    const listed = Object.fromEntries(
      Object.entries(NAMED).map(([operation, fields]) => [
        operation,
        Arr.sort(Object.keys(fields), Order),
      ]),
    );
    assert.deepStrictEqual(listed, contractFields());
  });

  it("probes every id a request names beside its target that is not one of the authorizer's own", () => {
    const probed = Arr.dedupe(Arr.map(ROWS, (row) => `${row.operation} ${row.field}`));
    const declared = Arr.flatMap(Object.entries(NAMED), ([operation, fields]) =>
      Arr.flatMap(Object.entries(fields), ([field, admission]) =>
        typeof admission === "string" && admission !== "shared" ? [] : [`${operation} ${field}`],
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
    () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const named = yield* fixture(send, org);
          const up = yield* leaks(send, named, "engine up");
          yield* TestLifecycle.engineDown;
          const down = yield* leaks(send, named, "engine down");
          assert.deepStrictEqual([...up, ...down], []);
        }),
      ),
  );
});
