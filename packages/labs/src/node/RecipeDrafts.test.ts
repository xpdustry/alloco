import { Catalog, Ids } from "@alloco/contract";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { Organisations } from "@alloco/server/access/OrganisationService.ts";
import { as, jsonText } from "@alloco/server/api/TestHttp.ts";
import { Builds } from "@alloco/server/builds/BuildService.ts";
import * as Parser from "@alloco/server/recipes/format/Parser.ts";
import { CommitCoordinator } from "@alloco/server/store/Commit.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { WriteSql } from "@alloco/server/store/WriteSql.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as Layer from "effect/Layer";
import * as EffectLogger from "effect/Logger";
import * as References from "effect/References";
import * as Result from "effect/Result";

import {
  booted,
  created,
  decodeAccepted,
  ended,
  game,
  NAMED,
  type Node,
  recipeOf,
  setUp,
  volumeIn,
  withNamedImage,
} from "#TestNode.ts";

/** Any alloco ID: a kind prefix and a 26-character suffix. */
const ANY_ID = /\b[a-z]{3}_[0-9a-z]{26}\b/u;

const PLANTED = "planted-7f3c9e1d-never-leaves";
const PROJECT_PLANTED = "planted-project-4b2a-never-leaves";

const check = (node: Node, yaml: string) =>
  node
    .send("/v1/recipe-checks", { method: "POST", cookie: node.cookie, json: { yaml } })
    .pipe(Effect.flatMap((sent) => as(Catalog.RecipeChecked)(sent.json)));

const draftOf = (node: Node, unit: Ids.UnitId) =>
  node.send(`/v1/units/${unit}/recipe-draft`, { cookie: node.cookie });

/** Every line the node logged meanwhile, through Effect's logger and its own event log. */
const logged: Array<string> = [];

const recording = Layer.succeed(
  Logger,
  Logger.of({
    emit: (event, fields) =>
      Effect.sync(() => {
        logged.push(`${event} ${Formatter.format(fields)}`);
      }),
  }),
);

const recorded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provide(
      EffectLogger.layer([
        EffectLogger.make((options) => {
          logged.push(Formatter.format(options.message), Formatter.format(options.cause));
        }),
      ]),
    ),
    Effect.provideService(References.MinimumLogLevel, "All"),
  );

/** A hostname waiting for DNS on the unit's HTTP port, as `alloco domain add` leaves one. */
const claimed = Effect.fn("claimed")(function* (unit: Ids.UnitId, hostname: string) {
  const id = yield* Ids.make("dom");
  const commits = yield* CommitCoordinator;
  yield* commits.commit(
    WriteSql.use((sql) =>
      Effect.as(
        sql`
          INSERT INTO domain_claim
            (id, port_id, kind, hostname, verification_token, acme_state, created_at, updated_at)
          SELECT ${id}, id, 'http', ${hostname}, ${"0".repeat(32)}, 'waiting_for_dns', 0, 0
          FROM unit_port WHERE unit_id = ${unit} AND http = 1
        `,
        { result: undefined },
      ),
    ),
  );
});

const succeededBuild = Effect.fn("succeededBuild")(function* (node: Node) {
  const sent = yield* node.send(`/v1/projects/${node.project.id}/builds`, {
    method: "POST",
    cookie: node.cookie,
    json: { repository: "https://github.com/acme/app", ref: "main" },
  });
  const { operationId } = yield* decodeAccepted(sent.json);
  yield* ended(operationId);
  const { value } = yield* (yield* Builds).list(node.admin, node.project.id, { limit: 50 });
  return yield* Effect.fromNullishOr(value.builds[0]);
});

layer(TestStore.platform, { buildPerTest: true })("labs/node/Recipe drafts", (it) => {
  it.effect("checks a draft without saving it, each problem at its path", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const fine = `slug: db
name: Database
kind: app
runtime: { image: postgres:18, user: { uid: 999, gid: 999 } }
readiness: { type: tcp, port: 5432 }
`;
        const checked = yield* check(node, fine);
        assert.deepStrictEqual(checked, { problems: [] });
        const broken = fine.replace("port: 5432", "port: 0").replace("kind: app", "kind: db");
        assert.deepStrictEqual((yield* check(node, broken)).problems, [
          { path: ["kind"], message: 'Expected "app" | "game"' },
          { path: ["readiness", "port"], message: "Expected a value between 1 and 65535" },
        ]);
        const unreadable = yield* check(node, "slug: [");
        assert.deepStrictEqual(
          unreadable.problems.map((problem) => problem.path),
          [[]],
        );
        const recipes = yield* node.send("/v1/recipes", { cookie: node.cookie });
        const listed = yield* jsonText(recipes.json);
        assert.notInclude(listed, "Database", "nothing was saved");
      }),
    ),
  );

  it.effect(
    "drafts a recipe from an app, its secrets, host ports, domains and data left out",
    () => {
      logged.length = 0;
      return booted(
        recorded(
          Effect.gen(function* () {
            const node = yield* setUp();
            yield* withNamedImage;
            const organisations = yield* Organisations;
            yield* organisations.addPortRange(node.admin, node.org, {
              fromPort: 32000,
              toPort: 32010,
            });
            const shared = yield* node.send(`/v1/projects/${node.project.id}/variables`, {
              method: "POST",
              cookie: node.cookie,
              json: {
                edits: [
                  {
                    op: "set",
                    key: "PROJECT_TOKEN",
                    kind: "secret",
                    value: PROJECT_PLANTED,
                    revision: null,
                  },
                ],
              },
            });
            const sharedBody = yield* jsonText(shared.json);
            assert.strictEqual(shared.status, 200, sharedBody);
            const unit = yield* created(node, {
              name: "Web App",
              kind: "app",
              process: {
                image: NAMED,
                user: { uid: 1000, gid: 1000 },
                cmd: ["serve", "--port", "8080"],
                workingDir: "/srv",
                readiness: { type: "http", port: 8080, path: "/health" },
              },
              mounts: [{ volumeId: node.volume.id, target: "/srv/data" }],
              ports: [
                { containerPort: 8080, protocol: "tcp", http: true },
                { containerPort: 9000, protocol: "udp", hostPort: 32005 },
              ],
              variables: [
                { key: "MOTD", kind: "value", value: "hello" },
                { key: "API_KEY", kind: "secret", value: PLANTED },
              ],
              start: true,
            });

            yield* claimed(unit.id, "play.example.com");
            const sent = yield* draftOf(node, unit.id);
            const body = yield* jsonText(sent.json);
            assert.strictEqual(sent.status, 200, body);
            const draft = yield* as(Catalog.RecipeDraft)(sent.json);
            const parsed = Parser.parse(draft.yaml);
            assert.isTrue(Result.isSuccess(parsed), body);
            if (Result.isFailure(parsed)) return;
            const recipe = parsed.success.recipe;
            assert.strictEqual(recipe.slug, "web-app");
            assert.strictEqual(recipe.kind, "app");
            assert.deepStrictEqual(recipe.runtime.cmd, ["serve", "--port", "8080"]);
            assert.deepStrictEqual(recipe.readiness, { type: "http", port: 8080, path: "/health" });
            assert.deepStrictEqual(
              recipe.ports.map((port) => [port.containerPort, port.protocol, port.exposure]),
              [
                [8080, "tcp", "http"],
                [9000, "udp", "public"],
              ],
            );
            assert.deepStrictEqual(recipe.volumes, [
              { name: "world", target: "/srv/data", sizeGiB: 1 },
            ]);
            assert.deepStrictEqual(recipe.variables["MOTD"]?.default, "hello");
            assert.deepInclude(recipe.variables["API_KEY"], { secret: true, required: true });
            assert.isUndefined(recipe.variables["PROJECT_TOKEN"]);
            assert.deepStrictEqual(draft.leftOut, [
              "The value of the secret API_KEY: each server made from the recipe sets its own.",
              "1 variable of the project.",
              "Host port 32005 of 9000/udp: each server publishes its own.",
              "1 domain.",
              "The volumes' contents: export a backup of each to move them.",
            ]);
            assert.deepStrictEqual(draft.copied, [
              "The value of MOTD, as its default.",
              "The command.",
              "The readiness check's path.",
            ]);
            assert.deepStrictEqual(draft.problems, []);
            assert.notMatch(body, ANY_ID, "no ID of the server, its volumes or its secrets");
            assert.notInclude(body, "32005\n");
            assert.notInclude(body, "play.example.com");

            // A build of this node is refused, with nothing of the server's secrets in the answer.
            const build = yield* succeededBuild(node);
            const local = yield* created(node, {
              name: "local",
              kind: "app",
              process: { buildId: build.id },
              variables: [{ key: "API_KEY", kind: "secret", value: PLANTED }],
            });
            const refused = yield* draftOf(node, local.id);
            const refusal = yield* jsonText(refused.json);
            assert.strictEqual(refused.status, 422, refusal);
            assert.include(refusal, "built on this node");

            for (const text of [body, refusal, ...logged]) {
              assert.notInclude(text, PLANTED);
              assert.notInclude(text, PROJECT_PLANTED);
            }
            assert.isAbove(logged.length, 0, "the logs were read");
          }),
        ),
        { logger: recording },
      );
    },
  );

  it.effect("drafts what the node would refuse as problems, writing paths as recipes do", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* withNamedImage;
        const unit = yield* created(node, {
          name: "tiny",
          kind: "app",
          limits: { cpuMillis: 500, memoryMiB: 12, pidsLimit: 10 },
          process: {
            image: NAMED,
            user: { uid: 1000, gid: 1000 },
            entrypoint: ["/bin/sh", "-c"],
            cmd: [],
            workingDir: "/srv/",
            readiness: { type: "console", doneLine: "Ready to accept connections" },
          },
          variables: [
            { key: "database__client", kind: "value", value: "mysql" },
            { key: "LITERAL", kind: "value", value: "$${{ as written }}" },
          ],
        });
        const draft = yield* draftOf(node, unit.id).pipe(
          Effect.flatMap((sent) => as(Catalog.RecipeDraft)(sent.json)),
        );
        assert.deepStrictEqual(draft.problems, [
          { path: ["limits", "memoryMiB"], message: "Expected a value between 16 and 4194304" },
          { path: ["limits", "pidsLimit"], message: "Expected a value between 16 and 65536" },
        ]);
        assert.deepStrictEqual(draft.copied, [
          "The value of LITERAL, as its default.",
          "The value of database__client, as its default.",
          "The entrypoint.",
          "The readiness check's line.",
        ]);
        const fixed = draft.yaml
          .replace("memoryMiB: 12", "memoryMiB: 16")
          .replace("pidsLimit: 10", "pidsLimit: 16");
        const parsed = Parser.parse(fixed);
        if (Result.isFailure(parsed)) return assert.fail(fixed);
        const runtime = parsed.success.recipe.runtime;
        assert.strictEqual(runtime.workingDir, "/srv");
        assert.isUndefined(runtime.cmd, "an empty command is the image's own");
        assert.strictEqual(
          parsed.success.recipe.variables["LITERAL"]?.default,
          "${{ as written }}",
          "a literal ${{ stays escaped through the draft",
        );
      }),
    ),
  );

  it.effect("names in leftOut each part of a server a recipe cannot hold", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* withNamedImage;
        const shared = yield* volumeIn(node, node.project.id, "shared");
        const other = yield* created(node, {
          name: "other",
          kind: "app",
          process: { image: NAMED, user: { uid: 1000, gid: 1000 } },
          mounts: [{ volumeId: shared.id, target: "/shared" }],
        });
        const first = yield* volumeIn(node, node.project.id, "data_1");
        const second = yield* volumeIn(node, node.project.id, "data-1");
        const unit = yield* created(node, {
          name: "full",
          kind: "app",
          process: {
            image: NAMED,
            user: { uid: 1000, gid: 1000 },
            capAdd: ["CHOWN"],
            shmSizeBytes: 128 * 1024 * 1024,
          },
          mounts: [
            { volumeId: first.id, target: "/a" },
            { volumeId: second.id, target: "/b" },
            { volumeId: shared.id, target: "/shared", readOnly: true },
          ],
          startsAfter: [other.id],
        });
        const file = yield* node.send(`/v1/units/${unit.id}/managed-files`, {
          method: "POST",
          cookie: node.cookie,
          json: { target: "/a/app.conf", content: "a=1" },
        });
        const fileBody = yield* jsonText(file.json);
        assert.strictEqual(file.status, 201, fileBody);
        const draft = yield* draftOf(node, unit.id).pipe(
          Effect.flatMap((sent) => as(Catalog.RecipeDraft)(sent.json)),
        );
        assert.deepStrictEqual(draft.leftOut, [
          "The volumes' contents: export a backup of each to move them.",
          "The read-only mount at /shared, another server's volume.",
          "1 managed file.",
          "The servers it starts after.",
          "Added capabilities (CHOWN): recipes cannot add them.",
          "The size of /dev/shm.",
        ]);
        const parsed = Parser.parse(draft.yaml);
        if (Result.isFailure(parsed)) return assert.fail(draft.yaml);
        assert.deepStrictEqual(
          parsed.success.recipe.volumes.map((volume) => volume.name),
          ["data-1", "data-1-2"],
          "two volumes named alike stay two",
        );
      }),
    ),
  );

  it.effect("keeps a recipe server's icon, stop signal and fixed values in its draft", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const yaml = `
slug: db
name: Database
icon: postgresql
kind: app
runtime:
  image: ${NAMED}
  user: { uid: 1000, gid: 1000 }
  stopSignal: SIGINT
  ipv4Only: true
  env: { HOME: /var/lib/postgresql }
`;
        const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml });
        yield* withNamedImage;
        const unit = yield* created(node, { name: "db", kind: "app", recipeRevisionId: revision });
        const draft = yield* draftOf(node, unit.id).pipe(
          Effect.flatMap((sent) => as(Catalog.RecipeDraft)(sent.json)),
        );
        const parsed = Parser.parse(draft.yaml);
        if (Result.isFailure(parsed)) return assert.fail(draft.yaml);
        assert.strictEqual(parsed.success.recipe.icon, "postgresql");
        assert.strictEqual(parsed.success.recipe.runtime.stopSignal, "SIGINT");
        assert.deepStrictEqual(parsed.success.recipe.runtime.env, { HOME: "/var/lib/postgresql" });
        assert.isTrue(parsed.success.recipe.runtime.ipv4Only, "it still listens on IPv4 only");
      }),
    ),
  );

  it.effect(
    "leaves out the variables a fixed value hides, and counts the fixed values as copied",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const yaml = `
slug: db
name: Database
kind: app
runtime:
  image: ${NAMED}
  user: { uid: 1000, gid: 1000 }
  env: { HOME: /var/lib/postgresql, LANG: C.UTF-8, FOO: fixed }
`;
          const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml });
          yield* withNamedImage;
          const set = (path: string, kind: string, key: string, value: string) =>
            node
              .send(path, {
                method: "POST",
                cookie: node.cookie,
                json: { edits: [{ op: "set", key, kind, value, revision: null }] },
              })
              .pipe(
                Effect.flatMap((sent) =>
                  Effect.map(jsonText(sent.json), (body) =>
                    assert.strictEqual(sent.status, 200, body),
                  ),
                ),
              );
          // A project secret of a fixed name; a server value made with it; a server secret added later.
          yield* set(`/v1/projects/${node.project.id}/variables`, "secret", "LANG", "dummy-lang");
          const unit = yield* created(node, {
            name: "db",
            kind: "app",
            recipeRevisionId: revision,
            variables: [
              { key: "HOME", kind: "value", value: "/dummy-home" },
              { key: "KEPT", kind: "value", value: "kept" },
            ],
          });
          yield* set(`/v1/units/${unit.id}/variables`, "secret", "FOO", "dummy-foo");
          const draft = yield* draftOf(node, unit.id).pipe(
            Effect.flatMap((sent) => as(Catalog.RecipeDraft)(sent.json)),
          );
          assert.deepStrictEqual(draft.problems, [], draft.yaml);
          const parsed = Parser.parse(draft.yaml);
          if (Result.isFailure(parsed)) return assert.fail(draft.yaml);
          assert.deepStrictEqual(Object.keys(parsed.success.recipe.variables), ["KEPT"]);
          assert.deepStrictEqual(parsed.success.recipe.runtime.env, {
            HOME: "/var/lib/postgresql",
            LANG: "C.UTF-8",
            FOO: "fixed",
          });
          assert.notInclude(draft.yaml, "dummy");
          for (const key of ["HOME", "FOO"]) {
            assert.include(
              draft.leftOut,
              `The variable ${key}: its recipe's fixed value of that name runs in its place.`,
            );
          }
          assert.notInclude(
            draft.leftOut,
            "The value of the secret FOO: each server made from the recipe sets its own.",
          );
          assert.includeMembers(
            [...draft.copied],
            [
              "The value of KEPT, as its default.",
              "The fixed value of HOME.",
              "The fixed value of LANG.",
              "The fixed value of FOO.",
            ],
          );
          assert.notInclude(draft.copied, "The value of HOME, as its default.");
          yield* recipeOf(node, { slug: "drafted", name: "Drafted", yaml: draft.yaml });
        }),
      ),
  );

  it.effect("names a recipe server's recipe steps as left out", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* created(node, game(node));
        const draft = yield* draftOf(node, unit.id).pipe(
          Effect.flatMap((sent) => as(Catalog.RecipeDraft)(sent.json)),
        );
        assert.include(
          draft.leftOut,
          "Its recipe's install steps and console commands: start from that recipe instead.",
        );
        assert.include(
          draft.leftOut,
          "The value of the secret RCON_PASSWORD: each server made from the recipe sets its own.",
        );
        assert.notInclude(draft.yaml, "hunter2");
        assert.notMatch(draft.yaml, ANY_ID);
        assert.isTrue(Result.isSuccess(Parser.parse(draft.yaml)));
        yield* recipeOf(node, { slug: "drafted", name: "Drafted", yaml: draft.yaml });
      }),
    ),
  );
});
