import { Access, Catalog, System } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { EventBus } from "#events/EventBus.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  as,
  Created,
  elsewhere,
  harness,
  inviteBob,
  type Request,
  seed,
  type Send,
  signIn,
} from "./TestHttp.ts";

/** Recognisable, and shaped like an id so it reaches whatever collects the ids a request names. */
const MARKER = "vol_7secretmarker0123456789abc";

const RECIPE = (variable: string) =>
  [
    "slug: sealed",
    "name: Sealed",
    "runtime:",
    "  image: alpine:3.20",
    "  user: { uid: 1000, gid: 1000 }",
    "  cmd: ['serve']",
    "  workingDir: /data",
    "volumes:",
    "  - name: data",
    "    target: /data",
    "install: []",
    "variables:",
    "  ACCESS_KEY:",
    variable,
  ].join("\n");

interface Scene {
  readonly org: string;
  readonly project: string;
  readonly unit: string;
  readonly recipe: string;
}

/**
 * One way a secret reaches the node, and the answer it gets: kept sealed, filed as a token's
 * request for its owner, or refused before anything is stored.
 */
interface Entry {
  readonly name: string;
  readonly as: "admin" | "agent";
  readonly call: (scene: Scene) => readonly [route: string, request: Request];
  readonly status: number;
}

const ENTRIES: ReadonlyArray<Entry> = [
  {
    name: "a server's secret variable",
    as: "admin",
    call: ({ unit }) => [
      `/v1/units/${unit}/variables`,
      {
        method: "POST",
        json: {
          edits: [{ op: "set", key: "TOKEN", kind: "secret", value: MARKER, revision: null }],
        },
      },
    ],
    status: 200,
  },
  {
    name: "a project's secret variable",
    as: "admin",
    call: ({ project }) => [
      `/v1/projects/${project}/variables`,
      {
        method: "POST",
        json: {
          edits: [{ op: "set", key: "TOKEN", kind: "secret", value: MARKER, revision: null }],
        },
      },
    ],
    status: 200,
  },
  {
    name: "a new server's secret variable",
    as: "admin",
    call: ({ project }) => [
      `/v1/projects/${project}/units`,
      {
        method: "POST",
        json: {
          name: "sealed",
          kind: "app",
          process: { image: "alpine:3.20", user: { uid: 1000, gid: 1000 } },
          variables: [{ key: "TOKEN", kind: "secret", value: MARKER }],
        },
      },
    ],
    status: 201,
  },
  {
    name: "an agent's new server with a secret variable, asked of its owner",
    as: "agent",
    call: ({ project }) => [
      `/v1/projects/${project}/units`,
      {
        method: "POST",
        json: {
          name: "asked",
          kind: "app",
          variables: [{ key: "TOKEN", kind: "secret", value: MARKER }],
        },
      },
    ],
    status: 202,
  },
  {
    name: "an agent's secret variable, asked of its owner",
    as: "agent",
    call: ({ unit }) => [
      `/v1/units/${unit}/variables`,
      {
        method: "POST",
        json: {
          edits: [{ op: "set", key: "ASKED", kind: "secret", value: MARKER, revision: null }],
        },
      },
    ],
    status: 202,
  },
  {
    name: "an integration's credential",
    as: "admin",
    call: ({ org }) => [
      `/v1/orgs/${org}/integrations`,
      {
        method: "POST",
        json: { name: "dns", kind: "cloudflare", address: "example.com", credential: MARKER },
      },
    ],
    status: 201,
  },
  {
    name: "an agent's integration credential, asked of its owner",
    as: "agent",
    call: ({ org }) => [
      `/v1/orgs/${org}/integrations`,
      {
        method: "POST",
        json: { name: "asked", kind: "cloudflare", address: "example.org", credential: MARKER },
      },
    ],
    status: 202,
  },
  {
    name: "a new recipe's secret default",
    as: "admin",
    call: () => [
      "/v1/recipes",
      {
        method: "POST",
        json: {
          slug: "leaky",
          name: "Leaky",
          yaml: RECIPE(`    secret: true\n    default: ${MARKER}`),
        },
      },
    ],
    status: 422,
  },
  {
    name: "a recipe revision's secret default",
    as: "admin",
    call: ({ recipe }) => [
      `/v1/recipes/${recipe}`,
      {
        method: "PATCH",
        json: { yaml: RECIPE(`    secret: true\n    default: ${MARKER}`), revision: 1 },
      },
    ],
    status: 422,
  },
];

const TableRow = Schema.Struct({ name: Schema.String });

/** Every row of every table, as text. */
const everyRow = ReadDb.use((readDb) =>
  readDb.read(
    SqlClient.SqlClient.use((sql) =>
      Effect.flatMap(
        sql`SELECT name FROM sqlite_master WHERE type = 'table'`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(TableRow))),
          Effect.orDie,
        ),
        (tables) =>
          Effect.forEach(
            tables,
            ({ name }) =>
              Effect.map(
                sql.unsafe(`SELECT * FROM "${name}"`).values,
                (rows) => `${name}: ${Formatter.format(rows)}`,
              ),
            { concurrency: 1 },
          ),
      ),
    ),
  ),
);

/** What another person reads: Bob, a Viewer of the organisation, and Carol, of another one. */
const reads = (send: Send, scene: Scene, viewer: string, stranger: string) =>
  Effect.forEach(
    [
      [viewer, `/v1/units/${scene.unit}`],
      [viewer, `/v1/units/${scene.unit}/variables`],
      [viewer, `/v1/projects/${scene.project}/variables`],
      [viewer, `/v1/projects/${scene.project}/units`],
      [viewer, `/v1/orgs/${scene.org}/integrations`],
      [viewer, `/v1/history?scope=org:${scene.org}`],
      [viewer, `/v1/operations?scope=org:${scene.org}`],
      [stranger, "/v1/recipes"],
      [stranger, `/v1/recipes/${scene.recipe}/revisions`],
    ] as const,
    ([cookie, route]) =>
      Effect.map(send(route, { cookie }), (sent) => `${route}: ${Formatter.format(sent.json)}`),
    { concurrency: 1 },
  );

layer(TestStore.platform, { buildPerTest: true })("api/SecretEntries", (it) => {
  it.effect("keeps a secret sealed through every way it enters, on every surface", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send, logged } = yield* harness;
        const admin = yield* signIn(send);
        const { project, first } = yield* seed(send, admin, org);
        const recipe = yield* send("/v1/recipes", {
          method: "POST",
          cookie: admin,
          json: { slug: "sealed", name: "Sealed", yaml: RECIPE("    secret: true") },
        }).pipe(Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)));
        const scene: Scene = { org, project: project.id, unit: first.id, recipe: recipe.id };
        const agent = yield* send("/v1/me/tokens", {
          method: "POST",
          cookie: admin,
          json: {
            name: "agent",
            grants: [{ scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID }],
          },
        }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
        const bus = yield* EventBus;
        const events = yield* bus.subscribe({});

        const answered = yield* Effect.forEach(
          ENTRIES,
          (entry) => {
            const [route, request] = entry.call(scene);
            const credential = entry.as === "agent" ? { bearer: agent.secret } : { cookie: admin };
            return Effect.map(send(route, { ...request, ...credential }), (sent) => ({
              entry: entry.name,
              status: sent.status,
              body: Formatter.format(sent.json),
            }));
          },
          { concurrency: 1 },
        );
        assert.deepStrictEqual(
          Arr.map(answered, ({ entry, status }) => `${entry}: ${status}`),
          Arr.map(ENTRIES, (entry) => `${entry.name}: ${entry.status}`),
        );
        const refusal = Arr.filter(answered, ({ status }) => status === 422);
        assert.include(refusal[0]?.body ?? "", "secret variables cannot have defaults");

        yield* inviteBob(send, admin, Access.orgScope(org));
        const viewer = yield* signIn(send, "bob");
        const other = yield* elsewhere(send, admin);
        const carol = yield* send("/v1/people", {
          method: "POST",
          cookie: admin,
          json: { username: "carol", password: "correct horse battery staple" },
        }).pipe(Effect.flatMap((sent) => as(System.Person)(sent.json)));
        yield* send("/v1/memberships", {
          method: "POST",
          cookie: admin,
          json: {
            personId: carol.id,
            scope: Access.orgScope(other.org.id),
            roleId: Access.VIEWER_ROLE_ID,
          },
        });
        const stranger = yield* signIn(send, "carol");

        const surfaces = {
          answers: answered,
          reads: yield* reads(send, scene, viewer, stranger),
          tables: yield* everyRow,
          logged: yield* logged,
          events: yield* Queue.clear(events),
        };
        for (const [surface, value] of Object.entries(surfaces)) {
          assert.notInclude(Formatter.format(value), MARKER, surface);
        }
      }),
    ),
  );
});
