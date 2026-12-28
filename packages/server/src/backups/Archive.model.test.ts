import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import { canDelete, finished, listed, type State } from "./Archive.ts";

interface Archive {
  readonly state: State;
  readonly safety: boolean;
  readonly reading: boolean;
}

const afterListing = ({ state, reading }: Archive, present: boolean) => {
  const next = listed(state, present, reading) ?? state;
  if (state === "done" || state === "missing")
    assert.strictEqual(next, present || reading ? "done" : "missing");
  else assert.strictEqual(next, state);
  return next;
};

it("protects the restore source and safety archive through listing and deletion", () => {
  explore<Archive>({
    initial: [{ state: "running", safety: false, reading: false }],
    maxStates: 20,
    *steps(archive) {
      const { state, safety, reading } = archive;
      if (state === "running") {
        for (const stored of [false, true]) {
          const result = finished(stored);
          assert.strictEqual(result, stored ? "done" : "failed");
          yield [stored ? "upload succeeds" : "upload fails", { ...archive, state: result }];
        }
      }
      if (state === "done")
        yield [reading ? "finish reading" : "start restore", { ...archive, reading: !reading }];
      if (state !== "deleting")
        yield [safety ? "unpin" : "pin safety copy", { ...archive, safety: !safety }];

      const allowed = canDelete(state, safety || reading);
      assert.strictEqual(allowed, state !== "running" && !safety && !reading);
      if (allowed) yield ["delete", { ...archive, state: "deleting" }];

      for (const present of [false, true]) {
        const next = afterListing(archive, present);
        yield [
          present ? "listing finds archive" : "listing misses archive",
          { ...archive, state: next },
        ];
      }
    },
    rules: {
      "a restore reads a completed archive": ({ reading, state }) => !reading || state === "done",
      "a pinned safety copy survives deletion": ({ safety, state }) =>
        !safety || state !== "deleting",
    },
  });
});
