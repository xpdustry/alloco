/**
 * Every root name starting `.alloco-` is alloco's own (an extraction's staging, the
 * temporaries writes fill, the folders a clear flattens into): no Files route may make, replace,
 * move or remove one, since every job on the volume sweeps what it finds there. Each job is
 * handed what it must leave alone, read when it runs.
 */
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as TestFiles from "./TestFiles.ts";
import { onNode } from "./TestFiles.ts";

const encoder = new TextEncoder();

/** How a call ended: done, or the refusal's tag and reason. */
const outcomeOf = <A, E extends { readonly _tag: string }, R>(call: Effect.Effect<A, E, R>) =>
  Effect.match(call, {
    onSuccess: () => "done",
    onFailure: (error) =>
      "reason" in error && typeof error.reason === "string"
        ? `${error._tag}: ${error.reason}`
        : error._tag,
  });

const RESERVED = "FilesPathRefused: this name is reserved for alloco. Choose another path.";

layer(TestStore.platform, { buildPerTest: true })("Files and alloco's reserved names", (it) => {
  it.effect("refuses every route that would make, replace, move or remove one", () =>
    onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const engine = yield* FakeEngineControl;
        yield* host.addFile(`${directory}/a`, encoder.encode("a"));
        yield* host.addFile(`${directory}/.alloco-1.tmp`, encoder.encode("half a save"));
        const workers = (yield* engine.created).length;
        const routes: Record<string, Effect.Effect<unknown, { readonly _tag: string }, never>> = {
          "save a temporary": files.writeFile(
            admin,
            unit,
            "/data/.alloco-2.tmp",
            encoder.encode("x"),
          ),
          "save into a staging": files.writeFile(
            admin,
            unit,
            "/data/.alloco-extract-op/f",
            encoder.encode("x"),
          ),
          "make a flattening folder": files.mkdir(admin, unit, "/data/.alloco-flat-1"),
          "rename onto a merge": files.rename(admin, unit, "/data/a", "/data/.alloco-merge-op"),
          "rename a temporary away": files.rename(admin, unit, "/data/.alloco-1.tmp", "/data/b"),
          "remove a staging": files.remove(admin, unit, "/data/.alloco-extract-op"),
          "extract into a staging": files.extractArchive(
            admin,
            unit,
            "/data/a",
            "/data/.alloco-extract-op",
            true,
          ),
          "extract a temporary": files.extractArchive(
            admin,
            unit,
            "/data/.alloco-1.tmp",
            "/data",
            true,
          ),
          "compress into a temporary": files.compressArchive(
            admin,
            unit,
            ["/data/a"],
            "/data/.alloco-x.tar",
            true,
          ),
          "compress a temporary": files.compressArchive(
            admin,
            unit,
            ["/data/.alloco-1.tmp"],
            "/data/x.tar",
            true,
          ),
          "upload into a merge": files.createUpload(admin, unit, "/data/.alloco-merge-op", 1),
        };
        const seen = yield* Effect.forEach(
          Object.entries(routes),
          ([name, call]) => Effect.map(outcomeOf(call), (outcome) => [name, outcome] as const),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(
          Object.fromEntries(seen),
          Object.fromEntries(Arr.map(Object.keys(routes), (name) => [name, RESERVED])),
        );
        const after = yield* engine.created;
        assert.lengthOf(after, workers, "no worker ran");
        for (const left of [".alloco-2.tmp", ".alloco-extract-op", ".alloco-flat-1", "b"]) {
          const entry = yield* host.entry(`${directory}/${left}`);
          assert.isUndefined(entry, left);
        }
        // Only the root's names: the same deeper, or without the dot, are a server's.
        const notes = yield* outcomeOf(
          files.writeFile(admin, unit, "/data/alloco-notes", encoder.encode("x")),
        );
        const deeper = yield* outcomeOf(files.mkdir(admin, unit, "/data/sub/.alloco-flat-1"));
        assert.deepStrictEqual([notes, deeper], ["done", "done"]);
      }),
    ),
  );

  it.effect("hands each job every path alloco manages or must remove", () =>
    onNode(({ admin, unit, volume, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const engine = yield* FakeEngineControl;
        const commits = yield* CommitCoordinator;
        yield* host.addFile(`${directory}/a`, encoder.encode("a"));
        yield* host.addFile(`${directory}/cfg/server.properties`, encoder.encode("secret"));
        yield* commits.commit(
          WriteSql.use((sql) =>
            Effect.as(
              sql`INSERT INTO file_redaction (unit_id, volume_id, rel_path, redacted_content, created_at)
                  VALUES (${unit}, ${volume.id}, 'cfg/server.properties', '', 0)`,
              { result: undefined },
            ),
          ),
        );
        const before = (yield* engine.created).length;
        yield* files.rename(admin, unit, "/data/a", "/data/b");
        yield* files.remove(admin, unit, "/data/b");
        yield* files.compressArchive(admin, unit, ["/data/cfg"], "/data/cfg.tar", true);
        yield* files.extractArchive(admin, unit, "/data/cfg.tar", "/data", true);
        const created = yield* engine.created;
        const jobs = yield* Effect.forEach(
          Arr.drop(created, before),
          ({ resolved }) =>
            Effect.map(TestWorker.jobOf(resolved), ({ job, input }) => ({
              job,
              exclude:
                typeof input === "object" && input !== null && "exclude" in input
                  ? input.exclude
                  : undefined,
            })),
          { concurrency: 1 },
        );
        const each = { exclude: ["cfg/server.properties"] };
        assert.deepStrictEqual(
          jobs,
          Arr.map(["rename", "remove", "compress", "extract"], (job) => ({ job, ...each })),
        );
      }),
    ),
  );
});
