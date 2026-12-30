import { Access, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { Authorizer, layer as authorizer } from "#access/Authorizer.ts";
import { Organisations } from "#access/Organisations.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { Roles } from "#access/Roles.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as AlertQueries from "./AlertQueries.ts";
import * as Alerts from "./Alerts.ts";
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
  // The world's own authorizer commits on the world's coordinator.
  const racer = yield* Effect.provide(
    Authorizer,
    Layer.fresh(authorizer).pipe(Layer.provide(Layer.succeed(CommitCoordinator, coordinator))),
  );
  return { racer, before: (between: Effect.Effect<void>) => Ref.set(next, between) };
});

const leave = (commits: CommitCoordinator["Service"], membership: Ids.MembershipId) =>
  commits
    .commit(
      WriteSql.use((sql) =>
        Effect.as(sql`DELETE FROM membership WHERE id = ${membership}`, { result: undefined }),
      ),
    )
    .pipe(Effect.orDie);

const { acknowledge, resolve } = AlertQueries;
const VERBS = Object.entries({ acknowledge, resolve });

const marked = Effect.fnUntraced(function* (alert: Ids.AlertId, marks: ReadonlyArray<unknown>) {
  const [row] = yield* TestAccess.select`
    SELECT acknowledged_at IS NOT NULL, acknowledged_by, resolved_at IS NOT NULL
    FROM alert WHERE id = ${alert}
  `;
  assert.deepStrictEqual(row, marks);
});

const UNTOUCHED = [0, null, 0];

const paperOf = Effect.fnUntraced(function* (org: Ids.OrgId) {
  const games = yield* TestAccess.project(org, "games");
  const paper = yield* TestAccess.unit(games, "paper");
  return { paper, scope: Access.unitScope(paper), inGames: Access.projectScope(games) };
});

layer(TestStore.platform, { buildPerTest: true })("ops/AlertQueries", (it) => {
  it.effect("lets whoever reads an alert change it only with power.control, by token too", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        const { scope } = yield* paperOf(org);
        const viewer = yield* TestAccess.join(admin, "vera", scope, Access.VIEWER_ROLE_ID);
        const operator = yield* TestAccess.join(admin, "omar", scope, Access.OPERATOR_ROLE_ID);
        const viewing = yield* TestAccess.agent(operator.principal, [
          { scope, roleId: Access.VIEWER_ROLE_ID },
        ]);
        const alert = yield* TestOps.alerted(scope, scope, 0, "crash_loop_halted");
        const { value: read } = yield* AlertQueries.list(viewer.principal, { limit: 10 });
        assert.deepStrictEqual(
          read.items.map(({ id }) => id),
          [alert],
        );
        for (const [, verb] of VERBS) {
          const refused = yield* Effect.flip(verb(viewer.principal, alert));
          assert.deepInclude(refused, {
            _tag: "Forbidden",
            missing: [{ kind: "permission", permission: "power.control", scope }],
          });
          const byToken = yield* TestAccess.refusal(verb(viewing, alert));
          assert.strictEqual(byToken, "Forbidden");
        }
        yield* marked(alert, UNTOUCHED);
        yield* AlertQueries.acknowledge(operator.principal, alert);
        yield* AlertQueries.resolve(operator.principal, alert);
        yield* marked(alert, [1, `person:${operator.person.id}`, 1]);
      }),
    ),
  );

  it.effect("hides an alert from whoever may not read it, whatever they hold", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        const { inGames } = yield* paperOf(org);
        // It operates the project, and reads none of its alerts.
        const { id: roleId } = yield* (yield* Roles).create(admin, org, {
          name: "Switch",
          permissions: ["power.control", "power.update"],
        });
        const { principal: switcher } = yield* TestAccess.join(admin, "sam", inGames, roleId);
        const agent = yield* TestAccess.agent(switcher, [{ scope: inGames, roleId }]);
        const other = yield* (yield* Organisations).create(admin, {
          name: "elsewhere",
          budget: TestAccess.BUDGET,
        });
        const elsewhere = Access.orgScope(other.id);
        const { principal: stranger } = yield* TestAccess.join(
          admin,
          "stan",
          elsewhere,
          Access.OWNER_ROLE_ID,
        );
        const backup = yield* TestOps.alerted(inGames, "volume:vol_world", 0, "backup_failed");
        const node = yield* TestOps.alerted("node", "domain:play.example", 1, "certificate_failed");
        for (const who of [switcher, agent, stranger]) {
          const { value } = yield* AlertQueries.list(who, { limit: 10 });
          assert.isEmpty(value.items);
          for (const [name, verb] of VERBS) {
            for (const alert of [backup, node]) {
              const refused = yield* TestAccess.refusal(verb(who, alert));
              assert.strictEqual(refused, "NotFound", `${name} by ${who.kind}`);
            }
          }
        }
        yield* marked(backup, UNTOUCHED);
        yield* marked(node, UNTOUCHED);
      }),
    ),
  );

  it.effect("weighs an alert of a deleted server on its project", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        const { paper, scope, inGames } = yield* paperOf(org);
        const operator = yield* TestAccess.join(admin, "omar", inGames, Access.OPERATOR_ROLE_ID);
        const viewer = yield* TestAccess.join(admin, "vera", inGames, Access.VIEWER_ROLE_ID);
        const alert = yield* TestOps.alerted(scope, scope, 0, "crash_loop_halted");
        yield* TestStore.write(
          WriteSql.use((sql) => sql`UPDATE unit SET deleted_at = 5 WHERE id = ${paper}`),
        );
        const refused = yield* Effect.flip(AlertQueries.acknowledge(viewer.principal, alert));
        assert.deepInclude(refused, {
          _tag: "Forbidden",
          missing: [{ kind: "permission", permission: "power.control", scope: inGames }],
        });
        const seen = yield* AlertQueries.acknowledge(operator.principal, alert);
        assert.strictEqual(seen.acknowledgedBy, `person:${operator.person.id}`);
      }),
    ),
  );

  it.effect(
    "changes a node alert for a token granted node.settings, and hides it from others",
    () =>
      TestAccess.world(({ admin, org }) =>
        Effect.gen(function* () {
          const node = (permission: "node.read" | "node.settings"): Access.TokenGrant => ({
            scope: Access.NODE_SCOPE,
            permission,
          });
          const owner = yield* TestAccess.agent(admin, [
            { scope: Access.orgScope(org), roleId: Access.OWNER_ROLE_ID },
          ]);
          const reader = yield* TestAccess.agent(admin, [node("node.read")]);
          const writer = yield* TestAccess.agent(admin, [node("node.read"), node("node.settings")]);
          const alert = yield* TestOps.alerted("node", "domain:a.example", 0, "certificate_failed");
          const byOwner = yield* TestAccess.refusal(AlertQueries.acknowledge(owner, alert));
          const byReader = yield* TestAccess.refusal(AlertQueries.acknowledge(reader, alert));
          assert.deepStrictEqual([byOwner, byReader], ["NotFound", "Forbidden"]);
          yield* AlertQueries.acknowledge(writer, alert);
          yield* marked(alert, [1, `token:${writer.id}`, 0]);
        }),
      ),
  );

  it.effect("names the late servers its reader may see, and counts the others", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        const { inGames, paper: web, scope } = yield* paperOf(org);
        const games = Ids.ProjectId.make(inGames.slice("project:".length));
        const cache = yield* TestAccess.unit(games, "cache");
        const other = yield* (yield* Organisations).create(admin, {
          name: "elsewhere",
          budget: TestAccess.BUDGET,
        });
        const safes = yield* TestAccess.project(other.id, "safes");
        const vault = yield* TestAccess.unit(safes, "vault");
        const share = yield* Ids.make("shr");
        yield* TestStore.write(
          WriteSql.use(
            (sql) => sql`
              INSERT INTO share (id, source_organisation_id, scope, receiving_organisation_id, created_at)
              VALUES (${share}, ${other.id}, ${Access.unitScope(vault)}, ${org}, 0)
            `,
          ),
        );
        const { commit } = yield* CommitCoordinator;
        yield* commit(
          Effect.map(
            Alerts.raise({
              kind: "dependency_ready_timeout",
              severity: "warning",
              scope,
              subject: scope,
              summary: Alerts.waitedOutSummary("web", 2),
              detail: { unit: "web", dependencies: 2 },
              related: [vault, cache],
              at: 0,
            }),
            (event) => ({ result: undefined, events: [event] }),
          ),
        );
        const summaryFor = (who: Principal) =>
          Effect.map(AlertQueries.list(who, { limit: 10 }), ({ value }) => value.items[0]?.summary);
        const owner = (name: string, on: Access.Scope) =>
          Effect.map(
            TestAccess.join(admin, name, on, Access.OWNER_ROLE_ID),
            ({ principal }) => principal,
          );
        const lena = yield* owner("lena", Access.orgScope(org));
        const carol = yield* owner("carol", Access.unitScope(web));
        const all = "web started without cache and vault: they were not ready in time.";
        yield* TestAccess.answers(summaryFor(admin), all);
        yield* TestAccess.answers(summaryFor(lena), all, "she reads what is shared with hers");
        yield* TestAccess.answers(
          summaryFor(carol),
          "web started without vault and 1 other server: they were not ready in time.",
        );
        yield* TestStore.write(WriteSql.use((sql) => sql`UPDATE share SET revoked_at = 1`));
        yield* TestAccess.answers(
          summaryFor(lena),
          "web started without cache and 1 other server: they were not ready in time.",
        );
        yield* TestAccess.answers(
          summaryFor(carol),
          "web started without 2 servers it starts after: they were not ready in time.",
        );
        yield* TestAccess.answers(
          TestAccess.select`SELECT summary FROM alert`,
          [["web started without 2 servers it starts after: they were not ready in time."]],
          "what is stored, and sent to Discord, names nobody else's",
        );
      }),
    ),
  );

  it.effect("changes no alert for a caller whose access ends before the change commits", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        const { scope } = yield* paperOf(org);
        const { racer, before } = yield* racing;
        const commits = yield* CommitCoordinator;
        const alert = yield* TestOps.alerted(scope, scope, 0, "crash_loop_halted");
        for (const [name, verb] of VERBS) {
          const writer = yield* TestAccess.join(admin, name, scope, Access.OPERATOR_ROLE_ID);
          yield* before(leave(commits, writer.membership.id));
          const refused = yield* TestAccess.refusal(
            verb(writer.principal, alert).pipe(Effect.provideService(Authorizer, racer)),
          );
          assert.strictEqual(refused, "NotFound", `${name} committed after access ended`);
        }
        yield* marked(alert, UNTOUCHED);
      }),
    ),
  );
});
