import { Access, Catalog } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  bodyAs,
  elsewhere,
  inviteBob,
  type Request,
  seed,
  type Send,
  signIn,
  withApi,
  mint,
  holding,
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
 * One way a secret reaches the node, and the answer it gets: kept sealed, or refused before
 * anything is stored, a token's refusal included.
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
      `/api/units/${unit}/variables`,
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
      `/api/projects/${project}/variables`,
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
      `/api/projects/${project}/units`,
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
    name: "an agent's new server with a secret variable, refused",
    as: "agent",
    call: ({ project }) => [
      `/api/projects/${project}/units`,
      {
        method: "POST",
        json: {
          name: "asked",
          kind: "app",
          variables: [{ key: "TOKEN", kind: "secret", value: MARKER }],
        },
      },
    ],
    status: 403,
  },
  {
    name: "an agent's secret variable, refused",
    as: "agent",
    call: ({ unit }) => [
      `/api/units/${unit}/variables`,
      {
        method: "POST",
        json: {
          edits: [{ op: "set", key: "ASKED", kind: "secret", value: MARKER, revision: null }],
        },
      },
    ],
    status: 403,
  },
  {
    name: "an integration's credential",
    as: "admin",
    call: ({ org }) => [
      `/api/orgs/${org}/integrations`,
      {
        method: "POST",
        json: { name: "dns", kind: "cloudflare", address: "example.com", credential: MARKER },
      },
    ],
    status: 201,
  },
  {
    name: "an agent's integration credential, refused",
    as: "agent",
    call: ({ org }) => [
      `/api/orgs/${org}/integrations`,
      {
        method: "POST",
        json: { name: "asked", kind: "cloudflare", address: "example.org", credential: MARKER },
      },
    ],
    status: 403,
  },
  {
    name: "a new recipe's secret default",
    as: "admin",
    call: () => [
      "/api/recipes",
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
      `/api/recipes/${recipe}`,
      {
        method: "PATCH",
        json: { yaml: RECIPE(`    secret: true\n    default: ${MARKER}`), revision: 1 },
      },
    ],
    status: 422,
  },
  {
    name: "the node's telemetry headers",
    as: "admin",
    call: () => [
      "/api/system/settings",
      {
        method: "PATCH",
        json: { otlpHeaders: `Authorization=Bearer ${MARKER}`, revision: 1 },
      },
    ],
    status: 200,
  },
  {
    name: "telemetry headers with no name, refused",
    as: "admin",
    call: () => [
      "/api/system/settings",
      { method: "PATCH", json: { otlpHeaders: MARKER, revision: 2 } },
    ],
    status: 422,
  },
];

const TableRow = Schema.Struct({ name: Schema.String });

/** Every row of every table, as text. */
const everyRow = ReadDb.use((readDb) =>
  readDb.read(
    ReadSql.use((sql) =>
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
                sql`SELECT * FROM ${sql(name)}`.values,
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
      [viewer, `/api/units/${scene.unit}`],
      [viewer, `/api/units/${scene.unit}/variables`],
      [viewer, `/api/projects/${scene.project}/variables`],
      [viewer, `/api/projects/${scene.project}/units`],
      [viewer, `/api/orgs/${scene.org}/integrations`],
      [viewer, `/api/history?scope=org:${scene.org}`],
      [viewer, `/api/operations?scope=org:${scene.org}`],
      [stranger, "/api/recipes"],
      [stranger, `/api/recipes/${scene.recipe}/revisions`],
    ] as const,
    ([cookie, route]) =>
      Effect.map(send.get(route, cookie), (sent) => `${route}: ${Formatter.format(sent.json)}`),
    { concurrency: 1 },
  );

layer(TestStore.platform, { buildPerTest: true })("api/SecretEntries", (it) => {
  it.effect(
    "keeps a secret sealed through every way it enters, on every surface",
    withApi(function* ({ send, logged }, { org }) {
      const admin = yield* signIn(send);
      const { project, first } = yield* seed(send, admin, org);
      const recipe = yield* send
        .post("/api/recipes", admin, {
          slug: "sealed",
          name: "Sealed",
          yaml: RECIPE("    secret: true"),
        })
        .pipe(bodyAs(Catalog.Recipe));
      const scene: Scene = { org, project: project.id, unit: first.id, recipe: recipe.id };
      const agent = yield* mint(send, admin, [
        { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
      ]);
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
      const { cookie: stranger } = yield* holding(
        send,
        admin,
        "carol",
        Access.orgScope(other.org.id),
        Access.VIEWER_ROLE_ID,
      );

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
  );
});
