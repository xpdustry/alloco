import { Catalog, Ids } from "@alloco/contract";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { Organisations } from "@alloco/server/access/Organisations.ts";
import { as, jsonText } from "@alloco/server/api/TestHttp.ts";
import { Builds } from "@alloco/server/builds/Builds.ts";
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
  NAMED,
  type Node,
  setUp,
  withNamedImage,
  status,
} from "#TestNode.ts";

/** Any alloco ID: a kind prefix and a 26-character suffix. */
const ANY_ID = /\b[a-z]{3}_[0-9a-z]{26}\b/u;

const PLANTED = "planted-7f3c9e1d-never-leaves";
const PROJECT_PLANTED = "planted-project-4b2a-never-leaves";

const draftOf = (node: Node, unit: Ids.UnitId) =>
  node.send.get(`/api/units/${unit}/recipe-draft`, node.cookie);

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
  const sent = yield* node.send.post(`/api/projects/${node.project.id}/builds`, node.cookie, {
    repository: "https://github.com/acme/app",
    ref: "main",
  });
  const { operationId } = yield* decodeAccepted(sent.json);
  yield* ended(operationId);
  const { value } = yield* (yield* Builds).list(node.admin, node.project.id, { limit: 50 });
  return yield* Effect.fromNullishOr(value.builds[0]);
});

layer(TestStore.platform, { buildPerTest: true })("labs/node/Recipe drafts", (it) => {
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
            const shared = yield* node.send.post(
              `/api/projects/${node.project.id}/variables`,
              node.cookie,
              {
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
            );
            yield* status(shared, 200);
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
            yield* status(sent, 200);
            const body = yield* jsonText(sent.json);
            const draft = yield* as(Catalog.RecipeDraft)(sent.json);
            const parsed = Parser.parse(draft.yaml);
            assert.isTrue(Result.isSuccess(parsed), body);
            if (Result.isFailure(parsed)) return;
            const recipe = parsed.success;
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
            yield* status(refused, 422);
            const refusal = yield* jsonText(refused.json);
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
});
