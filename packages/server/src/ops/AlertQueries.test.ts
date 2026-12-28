import { Access, type Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { Authorizer, layer as authorizer } from "#access/Authorizer.ts";
import { Organisations } from "#access/Organisations.ts";
import * as Roles from "#access/Roles.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as AlertQueries from "./AlertQueries.ts";
import * as TestOps from "./TestOps.ts";

/**
 * Alert queries whose next commit is preceded by `between`, committed on its own: what a
 * revocation landing after the caller's request began and before its change looks like.
 */
const racing = Effect.gen(function* () {
  const commits = yield* CommitCoordinator;
  const next = yield* Ref.make<Effect.Effect<void> | null>(null);
  const coordinator = CommitCoordinator.of({
    ...commits,
    commit: (body) =>
      Effect.andThen(
        Effect.flatMap(Ref.getAndSet(next, null), (between) => between ?? Effect.void),
        commits.commit(body),
      ),
  });
  const auth = yield* Authorizer.pipe(
    Effect.provide(
      Layer.fresh(authorizer).pipe(Layer.provide(Layer.succeed(CommitCoordinator, coordinator))),
    ),
  );
  const queries = {
    notifications: (
      principal: Parameters<typeof AlertQueries.notifications>[0],
      orgId: Parameters<typeof AlertQueries.notifications>[1],
    ) => AlertQueries.notifications(principal, orgId).pipe(Effect.provideService(Authorizer, auth)),
    list: (
      principal: Parameters<typeof AlertQueries.list>[0],
      filter: Parameters<typeof AlertQueries.list>[1],
    ) => AlertQueries.list(principal, filter).pipe(Effect.provideService(Authorizer, auth)),
    acknowledge: (
      principal: Parameters<typeof AlertQueries.acknowledge>[0],
      id: Parameters<typeof AlertQueries.acknowledge>[1],
    ) => AlertQueries.acknowledge(principal, id).pipe(Effect.provideService(Authorizer, auth)),
    resolve: (
      principal: Parameters<typeof AlertQueries.resolve>[0],
      id: Parameters<typeof AlertQueries.resolve>[1],
    ) => AlertQueries.resolve(principal, id).pipe(Effect.provideService(Authorizer, auth)),
  };
  return { queries, before: (between: Effect.Effect<void>) => Ref.set(next, between) };
});

const standing = Effect.succeed(AlertQueries);

const leave = (commits: CommitCoordinator["Service"], membership: Ids.MembershipId) =>
  commits
    .commit(
      WriteSql.use((sql) =>
        Effect.as(sql`DELETE FROM membership WHERE id = ${membership}`, { result: undefined }),
      ),
    )
    .pipe(Effect.orDie);

const VERBS = ["acknowledge", "resolve"] as const;

const marksOf = (alert: Ids.AlertId) =>
  Effect.map(
    TestAccess.select`
      SELECT acknowledged_at IS NOT NULL, acknowledged_by, resolved_at IS NOT NULL
      FROM alert WHERE id = ${alert}
    `,
    ([row]) => row,
  );

const UNTOUCHED = [0, null, 0];

/** Asserts what `effect` answers, so a test line reads as the read and what it finds. */
const answers = <A, E, R>(effect: Effect.Effect<A, E, R>, expected: unknown, message?: string) =>
  Effect.map(effect, (actual) => assert.deepStrictEqual<unknown>(actual, expected, message));

layer(TestStore.platform, { buildPerTest: true })("ops/AlertQueries", (it) => {
  it.effect("refuses to change an alert to whoever reads it without power.control there", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        const queries = yield* standing;
        const games = yield* TestAccess.project(org, "games");
        const paper = yield* TestAccess.unit(games, "paper");
        const scope = Access.unitScope(paper);
        const viewer = yield* TestAccess.join(admin, "vera", scope, Access.VIEWER_ROLE_ID);
        const operator = yield* TestAccess.join(admin, "omar", scope, Access.OPERATOR_ROLE_ID);
        for (const [index, verb] of VERBS.entries()) {
          const alert = yield* TestOps.alerted(scope, scope, index, "crash_loop_halted");
          const { value: read } = yield* queries.list(viewer.principal, { limit: 10 });
          assert.include(
            Arr.map(read.items, (item) => item.id),
            alert,
            "the viewer reads it",
          );
          const refused = yield* Effect.flip(queries[verb](viewer.principal, alert));
          assert.deepStrictEqual(
            [refused._tag, "missing" in refused ? refused.missing : null, yield* marksOf(alert)],
            ["Forbidden", [{ kind: "permission", permission: "power.control", scope }], UNTOUCHED],
            verb,
          );
          const changed = yield* queries[verb](operator.principal, alert);
          assert.strictEqual(
            verb === "acknowledge" ? changed.acknowledgedBy : changed.resolvedAt !== null,
            verb === "acknowledge" ? `person:${operator.person.id}` : true,
          );
          yield* queries.resolve(admin, alert);
        }
      }),
    ),
  );

  it.effect("hides an alert from whoever may not read it, whatever they hold", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        const queries = yield* standing;
        const games = yield* TestAccess.project(org, "games");
        const inGames = Access.projectScope(games);
        // Power and no settings: it operates the project, and reads none of its alerts.
        const blind = yield* Roles.create(admin, org, {
          name: "Switch",
          permissions: ["power.control", "power.update"],
        });
        const switcher = yield* TestAccess.join(admin, "sam", inGames, blind.id);
        const agent = yield* TestAccess.agent(switcher.principal, [
          { scope: inGames, roleId: blind.id },
        ]);
        const other = yield* (yield* Organisations).create(admin, {
          name: "elsewhere",
          budget: TestAccess.BUDGET,
        });
        const stranger = yield* TestAccess.join(
          admin,
          "stan",
          Access.orgScope(other.id),
          Access.OWNER_ROLE_ID,
        );
        const backup = yield* TestOps.alerted(inGames, "volume:vol_world", 0, "backup_failed");
        const node = yield* TestOps.alerted("node", "domain:play.example", 1, "certificate_failed");
        for (const verb of VERBS) {
          for (const [who, alert] of [
            [switcher.principal, backup],
            [agent, backup],
            [stranger.principal, backup],
            [switcher.principal, node],
            [agent, node],
          ] as const) {
            const refused = yield* TestAccess.refusal(queries[verb](who, alert));
            assert.strictEqual(refused, "NotFound", `${verb} by ${who.kind}`);
          }
        }
        yield* answers(Effect.all([marksOf(backup), marksOf(node)], { concurrency: 1 }), [
          UNTOUCHED,
          UNTOUCHED,
        ]);
      }),
    ),
  );

  it.effect("refuses a token the write its grants lack, whatever its owner holds", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        const queries = yield* standing;
        const games = yield* TestAccess.project(org, "games");
        const paper = yield* TestAccess.unit(games, "paper");
        const scope = Access.unitScope(paper);
        const lena = yield* TestAccess.join(admin, "lena", scope, Access.OPERATOR_ROLE_ID);
        const viewing = yield* TestAccess.agent(lena.principal, [
          { scope, roleId: Access.VIEWER_ROLE_ID },
        ]);
        const operating = yield* TestAccess.agent(lena.principal, [
          { scope, roleId: Access.OPERATOR_ROLE_ID },
        ]);
        const halted = yield* TestOps.alerted(scope, scope, 0, "crash_loop_halted");

        for (const verb of VERBS) {
          const refused = yield* TestAccess.refusal(queries[verb](viewing, halted));
          assert.strictEqual(refused, "Forbidden", verb);
        }
        yield* answers(marksOf(halted), UNTOUCHED, "nothing ran");
        const seen = yield* queries.acknowledge(operating, halted);
        assert.strictEqual(seen.acknowledgedBy, `token:${operating.id}`);
      }),
    ),
  );

  it.effect("weighs an alert of a deleted server on its project", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        const queries = yield* standing;
        const commits = yield* CommitCoordinator;
        const games = yield* TestAccess.project(org, "games");
        const paper = yield* TestAccess.unit(games, "paper");
        const scope = Access.unitScope(paper);
        const inGames = Access.projectScope(games);
        const operator = yield* TestAccess.join(admin, "omar", inGames, Access.OPERATOR_ROLE_ID);
        const viewer = yield* TestAccess.join(admin, "vera", inGames, Access.VIEWER_ROLE_ID);
        const alert = yield* TestOps.alerted(scope, scope, 0, "crash_loop_halted");
        yield* commits.commit(
          WriteSql.use((sql) =>
            Effect.as(sql`UPDATE unit SET deleted_at = 5 WHERE id = ${paper}`, {
              result: undefined,
            }),
          ),
        );
        const refused = yield* Effect.flip(queries.acknowledge(viewer.principal, alert));
        assert.deepStrictEqual(
          [refused._tag, "missing" in refused ? refused.missing : null],
          ["Forbidden", [{ kind: "permission", permission: "power.control", scope: inGames }]],
        );
        const seen = yield* queries.acknowledge(operator.principal, alert);
        assert.deepStrictEqual(
          [seen.acknowledgedBy, seen.resolvedAt !== null],
          [`person:${operator.person.id}`, true],
        );
      }),
    ),
  );

  it.effect(
    "changes a node alert for a token granted node.settings, and hides it from others",
    () =>
      TestAccess.world(({ admin, org }) =>
        Effect.gen(function* () {
          const queries = yield* standing;
          const owner = yield* TestAccess.agent(admin, [
            { scope: Access.orgScope(org), roleId: Access.OWNER_ROLE_ID },
          ]);
          const reader = yield* TestAccess.agent(admin, [
            { scope: Access.NODE_SCOPE, permission: "node.read" },
          ]);
          const operator = yield* TestAccess.staff(admin, "otto", Access.NODE_OPERATOR_ROLE_ID);
          const writer = yield* TestAccess.agent(
            admin,
            Arr.map(["node.read", "node.settings"] as const, (permission): Access.TokenGrant => ({
              scope: Access.NODE_SCOPE,
              permission,
            })),
          );
          const certificate = yield* TestOps.alerted(
            "node",
            "domain:play.example",
            0,
            "certificate_failed",
          );

          const refused = [
            yield* TestAccess.refusal(queries.acknowledge(owner, certificate)),
            yield* TestAccess.refusal(queries.acknowledge(reader, certificate)),
            yield* TestAccess.refusal(queries.acknowledge(operator.principal, certificate)),
          ];
          assert.deepStrictEqual(refused, ["NotFound", "Forbidden", "Forbidden"]);
          yield* answers(marksOf(certificate), UNTOUCHED);
          yield* queries.acknowledge(writer, certificate);
          yield* queries.resolve(writer, certificate);
          yield* answers(marksOf(certificate), [1, `token:${writer.id}`, 1]);
        }),
      ),
  );

  it.effect("changes no alert for a caller whose access ends before the change commits", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        const games = yield* TestAccess.project(org, "games");
        const paper = yield* TestAccess.unit(games, "paper");
        const scope = Access.unitScope(paper);
        const { queries, before } = yield* racing;
        const commits = yield* CommitCoordinator;
        const writers = [
          ["acknowledge", "bob"],
          ["resolve", "carol"],
        ] as const;
        for (const [index, [verb, name]] of writers.entries()) {
          const writer = yield* TestAccess.join(admin, name, scope, Access.OPERATOR_ROLE_ID);
          const alert = yield* TestOps.alerted(scope, `unit:${paper}`, index, "crash_loop_halted");
          yield* before(leave(commits, writer.membership.id));
          const refused = yield* TestAccess.refusal(queries[verb](writer.principal, alert));
          assert.strictEqual(refused, "NotFound", `${verb} committed after access ended`);
          yield* answers(marksOf(alert), UNTOUCHED);
          yield* queries.resolve(admin, alert);
        }
      }),
    ),
  );
});
