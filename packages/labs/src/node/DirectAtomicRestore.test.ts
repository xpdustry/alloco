/**
 * A direct edit that fails. One that must pin an image or prepare volumes saves nothing until it
 * has, so failing there leaves the saved configuration exactly as it was, with nothing to put
 * back. One that the engine then refuses new live limits for is already saved: it stays saved, and the
 * server says a restart is needed. An edit under way never jams its server: another request on
 * the same server is refused busy or saved on its own, and survives the edit failing.
 *
 * The other direct changes: a create whose process cannot be recorded is removed whole, and one
 * that fails later keeps its server, shown as a failed setup (`DirectGaps`); a delete is certain
 * from the commit that retires the server; a recipe run saves nothing.
 */
import { Catalog, type Ids, Runtime } from "@alloco/contract";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { as } from "@alloco/server/api/TestHttp.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { EngineWatcher } from "@alloco/server/units/EngineWatcher.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as Option from "effect/Option";

import {
  created,
  directoryOf,
  expectFile,
  IMAGE,
  NAMED,
  type Node,
  powered,
  status,
  unitOf,
  volumeIn,
  onNode,
} from "#TestNode.ts";

const post = (node: Node, path: string, json: unknown) => node.send.post(path, node.cookie, json);
const patch = (node: Node, unit: Ids.UnitId, json: unknown) =>
  node.send.patch(`/api/units/${unit}`, node.cookie, json);

const process = (image: string, cmd: ReadonlyArray<string>) => ({
  image,
  user: { uid: 1000, gid: 1000 },
  cmd,
});

/** A held helper's gate: once `armed`, `reached` when the helper runs, which waits for `release`. */
interface Gate {
  armed: boolean;
  readonly reached: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}

const gate = Effect.map(
  Effect.all(
    { reached: Deferred.make<void>(), release: Deferred.make<void>() },
    { concurrency: 1 },
  ),
  (deferreds): Gate => ({ armed: false, ...deferreds }),
);

/** A rename of `unit` at the revision it holds now: the answer's status and body. */
const renameNow = Effect.fn("renameNow")(function* (node: Node, unit: Ids.UnitId, name: string) {
  const current = yield* unitOf(node, unit);
  return yield* patch(node, unit, { revision: current.revision, name });
});

layer(TestStore.platform, { buildPerTest: true })("a direct change that fails", (it) => {
  it.effect(
    "saves a managed-file change made while an edit runs, and the edit's failure keeps it",
    () =>
      Effect.gen(function* () {
        const held = yield* gate;
        yield* onNode(
          function* (node) {
            const control = yield* FakeEngine.FakeEngineControl;
            yield* control.addImage(NAMED, { user: "appuser" });
            const files = yield* volumeIn(node, node.project.id, "files");
            const directory = yield* directoryOf(files.id);
            const unit = yield* created(node, {
              name: "writer",
              kind: "app",
              process: process(IMAGE, ["serve"]),
              mounts: [{ volumeId: files.id, target: "/data" }],
              variables: [{ key: "DB_PASS", kind: "secret", value: "top-secret" }],
            });
            const added = [];
            for (const [name, content] of [
              ["app.conf", "a={{DB_PASS}}"],
              ["other.conf", "b={{DB_PASS}}"],
            ] as const) {
              const sent = yield* post(node, `/api/units/${unit.id}/managed-files`, {
                target: `/data/${name}`,
                content,
              });
              yield* status(sent, 201);
              const file = yield* as(Runtime.ManagedFile)(sent.json);
              added.push(file);
            }
            yield* powered(node, unit.id, "start");
            const current = yield* unitOf(node, unit.id);
            // One edit: a process whose user must be resolved (held, then failing), the mount dropped.
            const sent = yield* patch(node, unit.id, {
              revision: current.revision,
              process: { image: NAMED, user: null },
              mounts: [],
            });
            yield* status(sent, 200);
            const change = yield* as(Catalog.UnitChange)(sent.json);
            yield* Deferred.await(held.reached);
            // Nothing of the edit is saved while it runs: no removal is recorded yet.
            const pending = yield* TestAccess.select`SELECT rel_path FROM file_redaction`;
            assert.deepStrictEqual(pending, []);
            // A rename is refused busy, and a managed-file delete is saved on its own.
            const renamed = yield* renameNow(node, unit.id, "renamed");
            assert.strictEqual(renamed.status, 409, Formatter.format(renamed.json));
            const [first] = added;
            const dropped = yield* node.send.delete(
              `/api/units/${unit.id}/managed-files/${first?.id}?revision=${first?.revision}`,
              node.cookie,
            );
            yield* status(dropped, 204);
            yield* Deferred.succeed(held.release, undefined);
            const operationId = yield* Effect.fromNullishOr(change.operationId);
            const operation = yield* (yield* OperationRunner).awaitOperation(operationId);
            assert.strictEqual(operation.state, "failed", operation.error ?? "");

            // The delete made meanwhile stands; the edit saved nothing and left nothing locked.
            const kept = yield* TestAccess.select`
            SELECT target FROM managed_file WHERE unit_id = ${unit.id} ORDER BY 1`;
            assert.deepStrictEqual(kept, [["/data/other.conf"]]);
            const after = yield* unitOf(node, unit.id);
            assert.deepStrictEqual(
              Arr.map(after.config?.mounts ?? [], (mount) => mount.volumeId),
              [files.id],
            );
            assert.strictEqual(after.revision, current.revision);
            const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
            assert.deepStrictEqual(locks, []);
            // The deleted file is redacted on the watcher's pass; the kept one stays.
            yield* (yield* EngineWatcher).reconcile;
            yield* expectFile(`${directory}/app.conf`, "a=<REDACTED_BY_ALLOCO>");
            yield* expectFile(`${directory}/other.conf`, "b=top-secret");
            // And the server is free for the next request.
            const next = yield* renameNow(node, unit.id, "renamed");
            yield* status(next, 200);
          },
          {
            onHelper: (resolved) =>
              resolved.process.cmd?.[0] === "resolve-user"
                ? Deferred.succeed(held.reached, undefined).pipe(
                    Effect.andThen(Deferred.await(held.release)),
                    Effect.as(Option.some({ exitCode: 1, logs: "it broke" })),
                  )
                : Effect.succeedNone,
          },
        );
      }),
  );
});
