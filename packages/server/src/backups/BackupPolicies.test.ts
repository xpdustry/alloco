import { Access } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as TestAccess from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";
import { expectValue } from "#units/TestLifecycle.ts";

import * as BackupPolicies from "./BackupPolicies.ts";
import { onNode } from "./TestBackups.ts";

const LOCAL = { kind: "local" } as const;

layer(TestStore.platform, { buildPerTest: true })("BackupPolicies", (it) => {
  it.effect("refuses a token whose grants stop short of its Owner's, changing nothing", () =>
    onNode(function* (scene) {
      const scope = Access.orgScope(scene.org);
      const lena = yield* TestAccess.join(scene.admin, "lena", scope, Access.OWNER_ROLE_ID);
      const agent = yield* TestAccess.agent(lena.principal, [
        { scope, roleId: Access.VIEWER_ROLE_ID },
      ]);
      const nightly = yield* BackupPolicies.create(lena.principal, scene.org, {
        name: "nightly",
        tiers: { daily: 7 },
        destination: LOCAL,
      });
      const refused = [
        yield* TestAccess.refusal(
          BackupPolicies.create(agent, scene.org, {
            name: "spare",
            tiers: { last: 1 },
            destination: LOCAL,
          }),
        ),
        yield* TestAccess.refusal(
          BackupPolicies.update(agent, nightly.id, {
            tiers: { last: 0 },
            revision: nightly.revision,
          }),
        ),
        yield* TestAccess.refusal(BackupPolicies.delete(agent, nightly.id, null)),
      ];
      assert.deepStrictEqual(refused, ["Forbidden", "Forbidden", "Forbidden"]);
      const { value: kept } = yield* BackupPolicies.list(lena.principal, scene.org);
      assert.deepStrictEqual(
        kept.map((policy) => [policy.name, policy.tiers]),
        [["nightly", { daily: 7 }]],
      );
    }),
  );

  it.effect("leaves a standing Owner, person or token, editing policies as before", () =>
    onNode(function* (scene) {
      const scope = Access.orgScope(scene.org);
      const lena = yield* TestAccess.join(scene.admin, "lena", scope, Access.OWNER_ROLE_ID);
      const agent = yield* TestAccess.agent(lena.principal, [
        { scope, roleId: Access.OWNER_ROLE_ID },
      ]);
      const operator = yield* TestAccess.join(scene.admin, "omar", scope, Access.OPERATOR_ROLE_ID);
      const nightly = yield* BackupPolicies.create(agent, scene.org, {
        name: "nightly",
        tiers: { daily: 7 },
        destination: LOCAL,
      });
      const weekly = yield* BackupPolicies.update(agent, nightly.id, {
        tiers: { weekly: 4 },
        revision: nightly.revision,
      });
      const renamed = yield* BackupPolicies.update(lena.principal, nightly.id, {
        name: "weekly",
        revision: weekly.revision,
      });
      assert.deepStrictEqual([renamed.name, renamed.tiers], ["weekly", { weekly: 4 }]);
      const pruning = yield* TestAccess.refusal(
        BackupPolicies.update(operator.principal, nightly.id, {
          tiers: { last: 0 },
          revision: renamed.revision,
        }),
      );
      const deleting = yield* TestAccess.refusal(
        BackupPolicies.delete(operator.principal, nightly.id, null),
      );
      assert.deepStrictEqual([pruning, deleting], ["Forbidden", "Forbidden"]);
      yield* expectValue(BackupPolicies.delete(agent, nightly.id, null), { reassigned: [] });
    }),
  );

  it.effect.each([{ last: 7 }, {}, { daily: 0 }, { last: 3, weekly: 0 }])(
    "refuses tiers %o, which never schedule a backup",
    (tiers) =>
      onNode(function* (scene) {
        const input = { name: "nightly", destination: LOCAL } as const;
        const created = yield* Effect.flip(
          BackupPolicies.create(scene.admin, scene.org, { ...input, tiers }),
        );
        assert.strictEqual(created._tag, "Invalid");
        assert.include(created.message, "hourly, daily, weekly or monthly");
        const nightly = yield* BackupPolicies.create(scene.admin, scene.org, {
          ...input,
          tiers: { last: 3, daily: 7 },
        });
        const updated = yield* TestAccess.refusal(
          BackupPolicies.update(scene.admin, nightly.id, { tiers, revision: nightly.revision }),
        );
        assert.strictEqual(updated, "Invalid");
      }),
  );
});
