/**
 * A direct change interrupted by the node's death after each of its operation's commits. Whatever
 * the cut, once the node is back and its operations resumed: a change that failed before it was
 * saved left the server as it was and touched nothing, one that was saved redacted only the secret
 * it dropped (even when Docker then refused its limits), and nothing is left locked or pending.
 */
import { Catalog, type Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as TestAccess from "#access/TestAccess.ts";
import { as } from "#api/TestHttp.ts";
import * as FakeEngine from "#engine/FakeEngine.ts";
import * as FakeHost from "#host/FakeHost.ts";
import { hostGid, hostUid } from "#host/Ownership.ts";
import * as FakeHelpers from "#lifecycle/FakeHelpers.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestOps from "#ops/TestOps.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import { booted, created, IMAGE, setUp, volumeIn } from "./TestNode.ts";

const KEPT = `
slug: kept
name: Kept
runtime:
  image: ${IMAGE}
  user: { uid: 1000, gid: 1000 }
  cmd: ["serve"]
  workingDir: /data
volumes:
  - name: world
    target: /data
variables:
  EULA: { secret: true, required: true }
managedFiles:
  - target: /data/eula.txt
    content: "eula={{EULA}}"
    templated: true
install:
  - name: Download
    shell: { script: "echo installing" }
`;
const DROPPED = KEPT.replace(
  'managedFiles:\n  - target: /data/eula.txt\n    content: "eula={{EULA}}"\n    templated: true\n',
  "",
);

const fileAt = Effect.fn("fileAt")(function* (path: string) {
  const entry = yield* (yield* FakeHost.FakeHostControl).entry(path);
  return entry?.type === "file" ? new TextDecoder().decode(entry.content) : null;
});

const directoryOf = Effect.fn("directoryOf")(function* (volume: Ids.VolumeId) {
  const record = yield* (yield* ReadDb).read(VolumeRows.fetchVolume(volume));
  return yield* Effect.fromNullishOr(record.allocation?.directory);
});

// Cut 1 is the request's own commit: its hook is the request's fiber, which this harness cannot
// kill without hanging the request, so the cuts start at the operation's first step and run
// through every commit until the operation finishes before the cut.
const MAX_CUT = 20;
/**
 * The move saved; saved, then failing at the limits Docker refuses; or failing before it is saved,
 * its revision's image unpinnable.
 */
const MOVES = ["saved", "limitsRefused", "unpinned"] as const;
const MISSING = "ghcr.io/acme/missing:1";

layer(TestStore.platform, { buildPerTest: true })("direct changes across a crash", (it) => {
  it.effect.each(MOVES)(
    "a recipe move that drops a file and swaps the world, %s, recovers after every commit",
    (move) =>
      Effect.gen(function* () {
        let crashed = 0;
        let reachedEnd = false;
        for (let cut = 2; cut <= MAX_CUT; cut += 1) {
          const directory = yield* TestStore.dataDir;
          // One engine and one host for both boots: the second finds what the first left.
          const workers = yield* Layer.build(
            TestOps.scriptedWorkers((body) =>
              Effect.succeed(
                Option.getOrElse(FakeHelpers.succeeded(body), () => ({ exitCode: 0, logs: "" })),
              ),
            ),
          );
          const engine = Layer.succeedContext(workers);
          const hosts = yield* Layer.build(FakeHost.layer);
          const host = Layer.succeedContext(hosts);
          const stalled = yield* Deferred.make<void>();
          let armed = false;
          let seen = 0;
          const first = yield* booted(
            Effect.gen(function* () {
              const node = yield* setUp();
              const control = yield* FakeHost.FakeHostControl;
              const recipe = yield* node
                .send("/v1/recipes", {
                  method: "POST",
                  cookie: node.cookie,
                  json: { slug: "kept", name: "Kept", yaml: KEPT },
                })
                .pipe(Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)));
              const game = yield* created(node, {
                name: "game",
                kind: "game",
                recipeRevisionId: recipe.latestRevision.id,
                mounts: [{ volumeId: node.volume.id, target: "/data" }],
                variables: [{ key: "EULA", kind: "secret", value: "true" }],
                start: true,
              });
              const world = yield* directoryOf(node.volume.id);
              const replacement = yield* volumeIn(node, node.project.id, "replacement");
              const theirs = yield* directoryOf(replacement.id);
              yield* control.addFile(`${theirs}/eula.txt`, new TextEncoder().encode("theirs"), {
                uid: hostUid(1000),
                gid: hostGid(1000),
              });
              const next = yield* node
                .send(`/v1/recipes/${recipe.id}`, {
                  method: "PATCH",
                  cookie: node.cookie,
                  json: {
                    yaml: move === "unpinned" ? DROPPED.replace(IMAGE, MISSING) : DROPPED,
                    revision: recipe.revision,
                  },
                })
                .pipe(Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)));
              const kept = yield* fileAt(`${world}/eula.txt`);
              assert.strictEqual(kept, "eula=true");
              // Whichever boot asks Docker for the limits, Docker refuses them.
              if (move === "limitsRefused") {
                const engine = yield* FakeEngine.FakeEngineControl;
                yield* engine.failNext("update container", 100, "server");
              }
              armed = true;
              const sent = yield* node.send(`/v1/units/${game.id}`, {
                method: "PATCH",
                cookie: node.cookie,
                json: {
                  revision: game.revision,
                  recipeRevisionId: next.latestRevision.id,
                  mounts: [{ volumeId: replacement.id, target: "/data" }],
                  ...(move === "limitsRefused"
                    ? { limits: { ...game.limits, cpuMillis: game.limits.cpuMillis + 250 } }
                    : {}),
                },
              });
              assert.strictEqual(sent.status, 200, Formatter.format(sent.json));
              const change = yield* as(Catalog.UnitChange)(sent.json);
              if (change.operationId === null)
                return yield* Effect.die("the move runs an operation");
              const operationRunner = yield* OperationRunner;
              // The node dies at the cut, or the operation ended before it.
              const died = yield* Effect.raceFirst(
                Effect.as(Deferred.await(stalled), true),
                Effect.as(operationRunner.awaitOperation(change.operationId), false),
              );
              return {
                died,
                operationId: change.operationId,
                unit: game.id,
                old: `${world}/eula.txt`,
                theirs: `${theirs}/eula.txt`,
                first: recipe.latestRevision.id,
                next: next.latestRevision.id,
                world: node.volume.id,
                replacement: replacement.id,
              };
            }),
            {
              directory,
              engine,
              host,
              onEvents: (events) => {
                if (!armed) return Effect.void;
                seen += events.filter(({ draft }) => draft.type === "operation.changed").length;
                return seen >= cut
                  ? Effect.interruptible(
                      Deferred.succeed(stalled, undefined).pipe(Effect.andThen(Effect.never)),
                    )
                  : Effect.void;
              },
            },
          );
          armed = false;
          yield* booted(
            Effect.gen(function* () {
              const operationRunner = yield* OperationRunner;
              yield* operationRunner.resumeAll;
              const ended = yield* operationRunner.awaitOperation(first.operationId);
              const label = `cut ${cut} (died ${String(first.died)}): operation ${ended.state} ${ended.error ?? ""}`;
              const old = yield* fileAt(first.old);
              const theirs = yield* fileAt(first.theirs);
              const pinned = yield* TestAccess.select`
                  SELECT s.recipe_revision_id FROM units u
                  JOIN effective_specs s ON s.id = u.desired_spec_id WHERE u.id = ${first.unit}
                `;
              const removals = yield* TestAccess.select`SELECT rel_path FROM file_redactions`;
              const mounts =
                yield* TestAccess.select`SELECT volume_id FROM mounts WHERE unit_id = ${first.unit}`;
              const locks = yield* TestAccess.select`SELECT resource_key FROM operation_locks`;
              // Nobody's file but the game's own is ever touched.
              assert.strictEqual(theirs, "theirs", label);
              assert.strictEqual(ended.state, move === "saved" ? "done" : "failed", label);
              if (move === "unpinned") {
                // It failed before it was saved: the server is as it was, and it touched nothing.
                assert.strictEqual(pinned[0]?.[0], first.first, label);
                assert.deepStrictEqual(mounts, [[first.world]], label);
                assert.strictEqual(old, "eula=true", label);
              } else {
                assert.strictEqual(pinned[0]?.[0], first.next, label);
                assert.deepStrictEqual(mounts, [[first.replacement]], label);
                assert.strictEqual(old, "eula=<REDACTED_BY_ALLOCO>", label);
              }
              assert.deepStrictEqual(removals, [], label);
              assert.deepStrictEqual(locks, [], label);
            }),
            { directory, engine, host },
          );
          if (!first.died) {
            reachedEnd = true;
            break;
          }
          crashed += 1;
        }
        assert.isAbove(crashed, 0, `${move} never hit a crash cut`);
        assert.isTrue(reachedEnd, `${move} still crashed at cut ${MAX_CUT}: raise MAX_CUT`);
      }),
  );
});
