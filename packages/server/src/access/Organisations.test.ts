import { Access, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as TestStore from "#store/TestStore.ts";

import { Memberships } from "./Memberships.ts";
import { Organisations } from "./Organisations.ts";
import * as Shares from "./Shares.ts";
import * as TestAccess from "./TestAccess.ts";

const { answers, BUDGET, publishes, refuses } = TestAccess;

layer(TestStore.platform, { buildPerTest: true })("access/Organisations", (it) => {
  it.effect("keeps budgets and creation to the node, and an organisation to its members", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const organisations = yield* Organisations;
        const { beta, lena, mia, rook } = yield* TestAccess.community(world);
        const { admin, org } = world;
        yield* refuses(
          "Forbidden",
          organisations.create(rook, { name: "mine", budget: BUDGET }),
          organisations.setBudget(rook, beta, { ...BUDGET, revision: 1 }),
          organisations.addPortRange(rook, beta, { fromPort: 1000, toPort: 1001 }),
          organisations.update(mia, org, { name: "ours", revision: 1 }),
        );
        yield* refuses("Forbidden", organisations.delete(rook, beta));
        yield* refuses("NotFound", organisations.get(lena, beta));

        const budget = { cpuMillis: 2000, memoryMiB: 4096, diskMiB: 20_480 };
        const budgeted = yield* organisations.setBudget(admin, beta, { ...budget, revision: 1 });
        assert.deepStrictEqual([budgeted.budget, budgeted.revision], [budget, 2]);
        const renamed = yield* organisations.update(rook, beta, { name: "r-team", revision: 2 });
        assert.deepStrictEqual([renamed.name, renamed.revision], ["r-team", 3]);
        yield* refuses(
          "Conflict",
          organisations.setBudget(admin, beta, { ...budget, revision: 2 }),
          organisations.update(rook, beta, { name: "again", revision: 2 }),
          organisations.create(admin, { name: "r-team", budget }),
        );
        const names = (principal: typeof admin) =>
          Effect.map(organisations.list(principal), ({ value }) => value.map(({ name }) => name));
        yield* answers(names(admin), ["r-team", "xpdustry"]);
        yield* answers(names(lena), ["xpdustry"]);
      }),
    ),
  );

  it.effect("gives each port to one organisation, and none of the node's own", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const organisations = yield* Organisations;
        const { beta } = yield* TestAccess.community(world);
        const { admin, org } = world;
        const add = (to: Ids.OrgId, fromPort: number, toPort: number) =>
          organisations.addPortRange(admin, to, { fromPort, toPort });
        const range = yield* add(org, 25_000, 25_099);
        yield* add(beta, 25_100, 25_199);
        const refused = yield* Effect.forEach(
          [
            [24_000, 25_000],
            [25_150, 25_250],
            [1, 100],
            [TestAccess.ALLOCO_PORT, TestAccess.ALLOCO_PORT],
          ] as const,
          ([from, to]) => Effect.flip(add(beta, from, to)),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(
          refused.map((error) => (error._tag === "Conflict" ? error.detail : error._tag)),
          [
            "Ports 24000-25000: assigned to another organisation. Choose a different range.",
            "Ports 25100-25199: overlaps another of the organisation's ranges.",
            "Ports 1-100: the node itself uses 80.",
            "Port 4180: the node itself uses 4180.",
          ],
        );
        yield* refuses("NotFound", organisations.releasePortRange(admin, beta, range.id));
        yield* organisations.releasePortRange(admin, org, range.id);
        yield* add(beta, 25_000, 25_099);
        const { value } = yield* organisations.get(admin, beta);
        assert.deepStrictEqual(
          value.portRanges.map(({ fromPort, toPort }) => [fromPort, toPort]),
          [
            [25_000, 25_099],
            [25_100, 25_199],
          ],
        );
      }),
    ),
  );

  it.effect(
    "deletes only an empty organisation, with its members, invites, shares, ports and name",
    () =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const organisations = yield* Organisations;
          const memberships = yield* Memberships;
          const { beta, onBeta, onPaper, rook } = yield* TestAccess.community(world);
          const { admin, org } = world;
          const full = yield* Effect.flip(organisations.delete(admin, org));
          assert.strictEqual(
            full._tag === "Conflict" ? full.detail : full._tag,
            "This organisation is not empty. Projects: 2, backup policies: 0, integrations: 0. Delete them first.",
          );
          const { invite } = yield* memberships.createInvite(admin, {
            scope: onBeta,
            role: Access.VIEWER_ROLE_ID,
          });
          const share = yield* Shares.create(admin, { scope: onPaper, receivingOrgId: beta });
          const ports = { fromPort: 25_000, toPort: 25_099 };
          yield* organisations.addPortRange(admin, beta, ports);
          yield* organisations.delete(admin, beta);
          yield* organisations.addPortRange(admin, org, ports);
          const ended = yield* TestAccess.select`
          SELECT (SELECT withdrawn_at IS NOT NULL FROM invite WHERE id = ${invite.id}),
            (SELECT revoked_at IS NOT NULL FROM share WHERE id = ${share.id})`;
          assert.deepStrictEqual(ended, [[1, 1]]);
          yield* refuses("NotFound", organisations.get(admin, beta));
          const { value: left } = yield* organisations.list(rook);
          assert.deepStrictEqual(left, []);
          yield* organisations.create(admin, { name: "beta", budget: BUDGET });
        }),
      ),
  );

  it.effect(
    "shares a server into an organisation its giver runs too, until either side ends it",
    () =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const memberships = yield* Memberships;
          const { beta, lena, lenaId, mia, onBeta, onPaper, rook } =
            yield* TestAccess.community(world);
          const { admin, org } = world;
          const watcher = yield* TestAccess.join(admin, "wren", onBeta, Access.VIEWER_ROLE_ID);
          const into = (receivingOrgId: Ids.OrgId) => ({ scope: onPaper, receivingOrgId });
          const nowhere = Ids.OrgId.make(`org_${TestAccess.NOWHERE}`);
          yield* refuses(
            "NotFound",
            Shares.create(lena, into(beta)),
            Shares.create(lena, into(nowhere)),
            Shares.create(rook, into(beta)),
          );
          const seen = yield* memberships.grant(admin, {
            person: lenaId,
            scope: onBeta,
            role: Access.VIEWER_ROLE_ID,
          });
          yield* refuses("Forbidden", Shares.create(lena, into(beta)));
          yield* refuses("Invalid", Shares.create(mia, into(org)));
          yield* memberships.update(admin, seen.id, { role: Access.OWNER_ROLE_ID });

          const [share, sharing] = yield* publishes(world, Shares.create(lena, into(beta)));
          const both = [
            `rights.changed:${share.id}`,
            `rights.changed:${share.id}`,
            "history.appended",
            "history.appended",
          ];
          assert.deepStrictEqual(sharing, both, "each side is told");
          yield* refuses("Conflict", Shares.create(admin, into(beta)));
          const listed = (principal: typeof admin, side: Ids.OrgId) =>
            Effect.map(Shares.list(principal, side), ({ value }) => [
              value.outgoing.map(({ id }) => id),
              value.incoming.map(({ id }) => id),
            ]);
          yield* answers(listed(mia, org), [[share.id], []]);
          yield* answers(listed(watcher.principal, beta), [[], [share.id]]);
          yield* refuses("NotFound", Shares.list(mia, beta));

          yield* refuses("Forbidden", Shares.revoke(watcher.principal, share.id));
          const [, ending] = yield* publishes(world, Shares.revoke(rook, share.id));
          assert.deepStrictEqual(ending, both);
          yield* refuses("NotFound", Shares.revoke(rook, share.id));
          const again = yield* Shares.create(lena, into(beta));
          yield* Shares.revoke(mia, again.id);
          yield* answers(listed(rook, beta), [[], []]);
        }),
      ),
  );
});
