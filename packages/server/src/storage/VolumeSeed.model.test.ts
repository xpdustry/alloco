import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import { finish, inspect } from "./VolumeSeed.ts";

interface Seed {
  readonly recorded: "fresh" | "started" | "skipped" | "done";
  readonly copying: "idle" | "first" | "retry";
  readonly partial: boolean;
}

it("keeps a volume out of service until an interrupted seed has been copied in full", () => {
  explore<Seed>({
    initial: [{ recorded: "fresh", copying: "idle", partial: false }],
    maxStates: 12,
    *steps(seed) {
      const { recorded, copying, partial } = seed;
      if (copying === "idle") {
        if (recorded === "done" || recorded === "skipped") return;
        const before = recorded === "fresh" ? undefined : "started";
        const missing = inspect(before, false);
        assert.strictEqual(missing._tag, partial ? "partial" : "skipped");
        if (missing._tag === "skipped")
          yield ["no declared volume", { ...seed, recorded: "skipped" }];

        const declared = inspect(before, true);
        if (declared._tag !== "copying") assert.fail("a declared volume needs a copy");
        assert.strictEqual(declared.retry, recorded === "started");
        yield [
          "begin copy",
          { recorded: "started", copying: declared.retry ? "retry" : "first", partial },
        ];
        return;
      }

      yield ["crash mid-copy", { ...seed, copying: "idle", partial: true }];
      const worker = { _tag: "copying", retry: copying === "retry" } as const;
      const copied = finish(worker, true);
      assert.strictEqual(copied, "done");
      yield ["copied", { recorded: "done", copying: "idle", partial: false }];
      const absent = finish(worker, false);
      assert.strictEqual(absent, partial ? "partial" : "skipped");
      yield [
        "source missing",
        { recorded: partial ? "started" : "skipped", copying: "idle", partial },
      ];
    },
    rules: {
      "partial data never passes as empty or complete": ({ partial, recorded }) =>
        !partial || recorded === "started",
    },
  });
});
