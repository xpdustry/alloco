import { Catalog, Gateway, Builds as Wire } from "@alloco/contract";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import { envLines } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { select } from "@alloco/server/access/TestAccess.ts";
import { as } from "@alloco/server/api/TestHttp.ts";
import { Builds } from "@alloco/server/builds/BuildService.ts";
import { COMMIT_PREFIX } from "@alloco/server/builds/FetchScript.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { CommitCoordinator } from "@alloco/server/store/Commit.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { WriteSql } from "@alloco/server/store/WriteSql.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as Option from "effect/Option";

import { booted, created, decodeAccepted, setUp } from "#TestNode.ts";

layer(TestStore.platform, { buildPerTest: true })("labs/node/Git builds", (it) => {
  it.effect("builds once and pins its image on a server made from it", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const first = yield* node.send(`/v1/projects/${node.project.id}/builds`, {
          method: "POST",
          cookie: node.cookie,
          json: { repository: "https://github.com/acme/app", ref: "main" },
        });
        assert.strictEqual(first.status, 202);
        const accepted = yield* decodeAccepted(first.json);
        assert.strictEqual(
          (yield* (yield* OperationRunner).awaitOperation(accepted.operationId)).state,
          "done",
        );
        const builds = yield* Builds;
        const { builds: value } = (yield* builds.list(node.admin, node.project.id, { limit: 50 }))
          .value;
        assert.strictEqual(value.length, 1);
        const build = value[0];
        if (build === undefined) return yield* Effect.die("no build");
        assert.strictEqual(build.state, "succeeded");
        const unit = yield* created(node, {
          name: "built",
          kind: "app",
          process: { buildId: build.id, user: { uid: 10001, gid: 10001 } },
          start: true,
        });
        assert.strictEqual(unit.observedState, "running");
        const detail = yield* node
          .send(`/v1/units/${unit.id}`, { cookie: node.cookie })
          .pipe(Effect.flatMap((sent) => as(Catalog.UnitSnapshot)(sent.json)));
        assert.strictEqual(detail.unit.config?.process?.imageDigest, build.imageId);
        const [container] = yield* (yield* Engine).listContainers({
          [Label.unit]: unit.id,
          [Label.kind]: "server",
        });
        assert.isDefined(container);
        assert.strictEqual(container?.image, build.imageId);
        const log = yield* node
          .send(`/v1/builds/${build.id}/log`, { cookie: node.cookie })
          .pipe(Effect.flatMap((sent) => as(Wire.BuildLog)(sent.json)));
        assert.isTrue(log.done);
        assert.isAbove(log.entries.length, 0);

        const other = yield* node
          .send(`/v1/orgs/${node.org}/projects`, {
            method: "POST",
            cookie: node.cookie,
            json: { name: "other" },
          })
          .pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
        const denied = (projectId: string, process: object, status = 422) =>
          node
            .send(`/v1/projects/${projectId}/units`, {
              method: "POST",
              cookie: node.cookie,
              json: { name: "forbidden", kind: "app", process },
            })
            .pipe(
              Effect.map((sent) =>
                assert.strictEqual(sent.status, status, canonicalJson(sent.json)),
              ),
            );
        yield* denied(other.id, { buildId: build.id, user: { uid: 10001, gid: 10001 } });
        for (const image of [build.imageId, `alloco.local/build:${build.id}`, "deadbeef"]) {
          yield* denied(node.project.id, { image, user: { uid: 10001, gid: 10001 } }, 400);
        }
        yield* (yield* CommitCoordinator).commit(
          WriteSql.use((sql) =>
            Effect.as(sql`UPDATE build SET image_removed_at = 1 WHERE id = ${build.id}`, {
              result: undefined,
            }),
          ),
        );
        yield* denied(node.project.id, { buildId: build.id, user: { uid: 10001, gid: 10001 } });
      }),
    ),
  );

  it.effect(
    "redacts a Git credential echoed by its fetch helper before exposing build logs",
    () => {
      const marker = "alloco-build-synthetic-secret";
      return booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const integration = yield* node
            .send(`/v1/orgs/${node.org}/integrations`, {
              method: "POST",
              cookie: node.cookie,
              json: {
                name: "git",
                kind: "git",
                address: "https://github.com/acme",
                credential: marker,
              },
            })
            .pipe(Effect.flatMap((sent) => as(Gateway.Integration)(sent.json)));
          const accepted = yield* node
            .send(`/v1/projects/${node.project.id}/builds`, {
              method: "POST",
              cookie: node.cookie,
              json: {
                repository: "https://github.com/acme/app",
                ref: "main",
                integrationId: integration.id,
              },
            })
            .pipe(Effect.flatMap((sent) => decodeAccepted(sent.json)));
          const done = yield* (yield* OperationRunner).awaitOperation(accepted.operationId);
          assert.strictEqual(done.state, "done", done.error ?? "");
          const [build] = (yield* (yield* Builds).list(node.admin, node.project.id, { limit: 50 }))
            .value.builds;
          if (build === undefined) return yield* Effect.die("no build available");
          const log = yield* node.send(`/v1/builds/${build.id}/log`, { cookie: node.cookie });
          assert.strictEqual(log.status, 200);
          assert.include(Formatter.format(log.json), "fetch fixture echoed");
          const containers = yield* (yield* FakeEngineControl).created;
          const credentialHolders = containers.filter(({ resolved }) =>
            envLines(resolved.process).includes(`GIT_TOKEN=${marker}`),
          );
          assert.lengthOf(credentialHolders, 1);
          const surfaces = {
            metadata: containers.map(({ resolved, ...other }) => {
              const { env: _env, ...process } = resolved.process;
              // The env as the process sees it: Redacted would print the same whatever it held.
              return {
                ...other,
                ...resolved,
                process,
                env: envLines(resolved.process).filter((entry) => entry !== `GIT_TOKEN=${marker}`),
              };
            }),
            integration,
            build,
            log: log.json,
            operation: done,
            journal: yield* select`SELECT * FROM operation_step`,
            database: yield* select`SELECT * FROM secret_version`,
          };
          for (const [surface, value] of Object.entries(surfaces)) {
            assert.notInclude(Formatter.format(value), marker, surface);
          }
        }),
        {
          onHelper: (resolved) =>
            Effect.succeed(
              envLines(resolved.process).includes(`GIT_TOKEN=${marker}`)
                ? Option.some({
                    exitCode: 0,
                    logs: `fetch fixture echoed ${marker}\n${COMMIT_PREFIX}${"a".repeat(40)}\n`,
                  })
                : Option.none(),
            ),
        },
      );
    },
  );
});
