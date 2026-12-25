import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as TestAccess from "#access/TestAccess.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import * as Alerts from "./AlertService.ts";

layer(TestStore.platform, { buildPerTest: true })("ops/Alerts", (it) => {
  it.effect("keeps what an alert says to a bounded size, however much it was given", () =>
    TestAccess.world(() =>
      Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        const long = "x".repeat(100_000);
        const detail = Object.fromEntries(
          Array.from({ length: 500 }, (_, index) => [`key${index}`, `${index}${long}`]),
        );
        yield* commits.commit(
          Effect.map(
            Alerts.raise({
              kind: "crash_loop_halted",
              severity: "critical",
              scope: "node",
              subject: "unit:unt_huge",
              summary: long,
              detail,
              at: 0,
            }),
            (event) => ({ result: undefined, events: [event] }),
          ),
        );
        const [stored] = yield* TestAccess.select`
          SELECT length(summary), length(detail_json), (SELECT count(*) FROM json_each(detail_json))
          FROM alert
        `;
        const [summary, json, keys] = stored ?? [];
        assert.isAtMost(Number(summary), 1024);
        assert.isAtMost(Number(json), 8192);
        assert.isAtLeast(Number(keys), 1, "the first keys are kept, shortened");
      }),
    ),
  );
});
