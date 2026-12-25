import { Access } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as TestFiles from "#storage/TestFiles.ts";
import * as TestStore from "#store/TestStore.ts";

import { makeUnitChangeCommits } from "./UnitChangeCommits.ts";

layer(TestStore.platform, { buildPerTest: true })("UnitChangeCommits", (it) => {
  it.effect("an empty change commits without requiring engine readiness", () =>
    TestFiles.onNode(({ admin, unit }) =>
      Effect.gen(function* () {
        const { commit, commitOperation } = yield* makeUnitChangeCommits({
          workerImage: TestFiles.WORKER,
        });
        const change = {
          action: "unit.update",
          targets: { unit },
          request: {},
          kind: "unit.update",
          unitId: unit,
          scope: Access.unitScope(unit),
          checks: [],
          locks: [],
          steps: [],
          write: () => Effect.succeed([]),
        } as const;
        const offline = () => Effect.die("engine unavailable");
        // @ts-expect-error -- only a nonempty plan can produce an operation ID.
        const invalid = commitOperation(admin, change, offline);
        assert.isTrue(Effect.isEffect(invalid));
        const result = yield* commit(admin, change, offline);
        assert.isNull(result);
      }),
    ),
  );
});
