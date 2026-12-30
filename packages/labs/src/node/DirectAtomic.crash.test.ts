/**
 * A direct change interrupted by the node's death after each of its operation's commits. Whatever
 * the cut, once the node is back and its operations resumed: a change that failed before it was
 * saved left the server as it was and touched nothing, one that was saved redacted only the secret
 * it dropped (even when the engine then refused its limits), and nothing is left locked or pending.
 */
import { Catalog } from "@alloco/contract";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { as, bodyAs } from "@alloco/server/api/TestHttp.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";

import {
  booted,
  created,
  directoryOf,
  fileAt,
  IMAGE,
  volumeIn,
  onNode,
  mortal,
  expectFile,
} from "#TestNode.ts";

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
install:
  - name: Download
    shell: { script: "echo installing" }
`;
const DROPPED = KEPT.replace(
  'managedFiles:\n  - target: /data/eula.txt\n    content: "eula={{EULA}}"\n',
  "",
);

// Cut 1 is the request's own commit: its hook is the request's fiber, which this harness cannot
// kill without hanging the request, so the cuts start at the operation's first step and run
// through every commit until the operation finishes before the cut.
const MAX_CUT = 20;
/**
 * The move saved; saved, then failing at the limits the engine refuses; or failing before it is saved,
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
          const { arm, diedDuring, first: dying, kept, resumed } = yield* mortal(cut);
          const first = yield* onNode(function* (node) {
            const control = yield* FakeHost.FakeHostControl;
            const recipe = yield* node.send
              .post("/api/recipes", node.cookie, { slug: "kept", name: "Kept", yaml: KEPT })
              .pipe(bodyAs(Catalog.Recipe));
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
            const next = yield* node.send
              .patch(`/api/recipes/${recipe.id}`, node.cookie, {
                yaml: move === "unpinned" ? DROPPED.replace(IMAGE, MISSING) : DROPPED,
                revision: recipe.revision,
              })
              .pipe(bodyAs(Catalog.Recipe));
            yield* expectFile(`${world}/eula.txt`, "eula=true");
            // Whichever boot asks the engine for the limits, the engine refuses them.
            if (move === "limitsRefused") {
              const engine = yield* FakeEngine.FakeEngineControl;
              yield* engine.failNext("update container", 100, "server");
            }
            yield* arm;
            const sent = yield* node.send.patch(`/api/units/${game.id}`, node.cookie, {
              revision: game.revision,
              recipeRevisionId: next.latestRevision.id,
              mounts: [{ volumeId: replacement.id, target: "/data" }],
              ...(move === "limitsRefused"
                ? { limits: { ...game.limits, cpuMillis: game.limits.cpuMillis + 250 } }
                : {}),
            });
            assert.strictEqual(sent.status, 200, Formatter.format(sent.json));
            const change = yield* as(Catalog.UnitChange)(sent.json);
            if (change.operationId === null) return yield* Effect.die("the move runs an operation");
            const died = yield* diedDuring(change.operationId);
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
          }, dying);
          yield* booted(
            Effect.gen(function* () {
              const ended = yield* resumed(first.operationId);
              const label = `cut ${cut} (died ${String(first.died)}): operation ${ended.state} ${ended.error ?? ""}`;
              const old = yield* fileAt(first.old);
              const theirs = yield* fileAt(first.theirs);
              const pinned = yield* TestAccess.select`
                  SELECT s.recipe_revision_id FROM unit u
                  JOIN effective_spec s ON s.id = u.desired_spec_id WHERE u.id = ${first.unit}
                `;
              const removals = yield* TestAccess.select`SELECT rel_path FROM file_redaction`;
              const mounts =
                yield* TestAccess.select`SELECT volume_id FROM mount WHERE unit_id = ${first.unit}`;
              const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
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
            kept,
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
