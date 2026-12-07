/**
 * A managed file or a key patch alloco would write at a root name it keeps for its own files
 * (`.alloco-*`) is refused when it is saved: every job on the volume sweeps those names, and no
 * Files route may touch them.
 */
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as TestStore from "#store/TestStore.ts";

import { KeyPatches } from "./KeyPatches.ts";
import { ManagedFiles } from "./ManagedFiles.ts";
import { onNode } from "./TestFiles.ts";

/** How a save ended: done, or its error's tag, code and detail. */
const outcomeOf = <A, E extends { readonly _tag: string }, R>(call: Effect.Effect<A, E, R>) =>
  Effect.match(call, {
    onSuccess: () => "done",
    onFailure: (error) =>
      "code" in error && "detail" in error
        ? `${error._tag} ${String(error.code)}: ${String(error.detail)}`
        : error._tag,
  });

const KEPT = "This name is reserved for alloco. Choose another path.";

layer(TestStore.platform, { buildPerTest: true })("Targets on alloco's root names", (it) => {
  it.effect("are refused to a managed file and to a key patch, and only at the root", () =>
    onNode(({ admin, unit }) =>
      Effect.gen(function* () {
        const managed = yield* ManagedFiles;
        const patches = yield* KeyPatches;
        const file = (target: string) =>
          outcomeOf(managed.create(admin, unit, { target, content: "x\n" }));
        const patch = (target: string) =>
          outcomeOf(
            patches.set(admin, unit, {
              target,
              format: "properties",
              entries: [{ key: "motd", value: "hi" }],
              revision: null,
            }),
          );
        const seen = {
          file: yield* file("/data/.alloco-1.tmp"),
          "file below": yield* file("/data/.alloco-extract-op/x"),
          patch: yield* patch("/data/.alloco-2.tmp"),
          "file elsewhere": yield* file("/data/cfg/.alloco-1.tmp"),
          "patch elsewhere": yield* patch("/data/alloco-notes.properties"),
        };
        assert.deepStrictEqual(seen, {
          file: `Conflict managed_file_conflict: .alloco-1.tmp: ${KEPT}`,
          "file below": `Conflict managed_file_conflict: .alloco-extract-op/x: ${KEPT}`,
          patch: `Conflict key_patch_conflict: /data/.alloco-2.tmp: ${KEPT}`,
          "file elsewhere": "done",
          "patch elsewhere": "done",
        });
      }),
    ),
  );
});
