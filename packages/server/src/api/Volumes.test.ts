import { Errors } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { ADMIN } from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";

import { as, MiB, withSeed } from "./TestHttp.ts";

const decodeConflict = as(
  Schema.Struct({ code: Errors.ConflictCode, capacity: Schema.Array(Errors.Capacity) }),
);

layer(TestStore.platform, { buildPerTest: true })("volume routes", (it) => {
  describe("capacity refusals", () => {
    it.effect(
      "name the resource, what was asked and what is left",
      withSeed(function* ({ send, cookie, project }) {
        const budget = ADMIN.budget.diskMiB * MiB;
        const over = yield* send.post(`/api/projects/${project.id}/volumes`, cookie, {
          name: "huge",
          capBytes: budget + MiB,
          ownerUid: 1000,
          ownerGid: 1000,
        });
        assert.strictEqual(over.status, 409);
        const conflict = yield* decodeConflict(over.json);
        assert.strictEqual(conflict.code, "budget_exceeded");
        assert.deepStrictEqual(conflict.capacity, [
          { resource: "disk", requested: budget + MiB, available: budget, limit: budget },
        ]);
      }),
    );
  });
});
