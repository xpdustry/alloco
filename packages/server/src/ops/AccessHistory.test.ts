import { Access, type Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import { Memberships } from "#access/MembershipService.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { Roles } from "#access/RoleService.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Tokens } from "#access/TokenService.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as History from "./HistoryQueries.ts";

const changes = Effect.fn("AccessHistoryTest.changes")(function* (
  principal: Principal,
  scope: Access.Scope,
  search?: string,
) {
  const queries = yield* History.HistoryQueries;
  const { value } = yield* queries.list(principal, {
    scope,
    category: "access",
    search,
    limit: 50,
  });
  return value.items;
}, Effect.provide(History.layer));

layer(TestStore.platform, { buildPerTest: true })("access/AccessHistory", (it) => {
  it.effect("records one multi-place invitation and acceptance without ever storing its code", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const one = yield* TestAccess.project(org, "games");
        const two = yield* TestAccess.project(org, "services");
        const scope = Access.orgScope(org);
        const offer = {
          scope: Access.projectScope(one),
          additionalScopes: [Access.projectScope(two)],
          role: Access.VIEWER_ROLE_ID,
        };
        const { code, invite } = yield* memberships.createInvite(admin, offer);
        const first = yield* memberships.acceptInvite(Redacted.make(code), {
          kind: "new",
          username: "sara",
          password: TestAccess.PASSWORD,
        });
        const spare = yield* memberships.createInvite(admin, offer);
        yield* memberships.withdrawInvite(admin, spare.invite.id);
        yield* Effect.flip(memberships.withdrawInvite(admin, spare.invite.id));
        const rows = yield* changes(admin, scope);
        assert.sameMembers(
          rows.map((row) => row.verb),
          [
            "access.invite.created",
            "access.invite.accepted",
            "access.invite.created",
            "access.invite.withdrawn",
          ],
        );
        for (const word of ["revoked", "withdrawn"]) {
          const found = yield* changes(admin, scope, word);
          assert.deepStrictEqual(
            found.map((row) => row.verb),
            ["access.invite.withdrawn"],
            word,
          );
        }
        const accepted = rows.find((row) => row.verb === "access.invite.accepted");
        assert.strictEqual(accepted?.actor, `person:${first.person.id}`);
        assert.strictEqual(accepted?.detail["inviteId"], invite.id);
        assert.strictEqual(accepted?.detail["places"], "xpdustry / games, xpdustry / services");
        const leaked =
          yield* TestAccess.select`SELECT id FROM history_entry WHERE instr(detail_json, ${code}) > 0`;
        assert.isEmpty(leaked);
        const limited = yield* TestAccess.agent(admin, [{ scope, permission: "settings.read" }]);
        const hidden = yield* changes(limited, scope, "invite");
        assert.isEmpty(hidden);
      }),
    ),
  );

  it.effect(
    "records role and membership changes with the affected person, scoped to their organisation",
    () =>
      TestAccess.world(({ admin, org }) =>
        Effect.gen(function* () {
          const memberships = yield* Memberships;
          const roles = yield* Roles;
          const scope = Access.orgScope(org);
          const user = yield* TestAccess.staff(admin, "sara", Access.NODE_VIEWER_ROLE_ID);
          const role = yield* roles.duplicate(admin, org, Access.VIEWER_ROLE_ID, "Support");
          const grant = yield* memberships.grant(admin, {
            scope,
            person: user.person.id,
            role: role.id,
          });
          yield* memberships.update(admin, grant.id, { role: Access.OPERATOR_ROLE_ID });
          yield* memberships.remove(admin, grant.id);
          yield* roles.delete(admin, org, role.id);
          const rows = yield* changes(admin, scope, "sara");
          assert.sameMembers(
            rows.map((row) => row.verb),
            ["access.member.granted", "access.member.updated", "access.member.removed"],
          );
          assert.isTrue(
            rows.every((row) => row.detail["member"] === "sara" && row.actorName?.name === "piper"),
          );
          const support = yield* changes(admin, scope, "Support");
          assert.sameMembers(
            support.map((row) => row.verb),
            ["access.role.created", "access.role.deleted", "access.member.granted"],
          );
          const limited = yield* TestAccess.agent(admin, [{ scope, permission: "settings.read" }]);
          const hidden = yield* changes(limited, scope);
          assert.isEmpty(hidden);
        }),
      ),
  );

  it.effect(
    "files a role by the permissions it gives, and a change by what it adds and takes",
    () =>
      TestAccess.world(({ admin, org }) =>
        Effect.gen(function* () {
          const roles = yield* Roles;
          const made = yield* roles.create(admin, org, {
            name: "Keeper",
            permissions: ["files.write", "console.read"],
          });
          yield* roles.update(admin, org, made.id, {
            name: "Keeper",
            permissions: ["console.send", "files.read"],
            revision: made.revision,
          });
          const rows = yield* changes(admin, Access.orgScope(org), "Keeper");
          const detail = (verb: string) =>
            rows.find((row) => row.verb === verb)?.detail ?? assert.fail(verb);
          assert.deepInclude(detail("access.role.created"), {
            permissions: "console.read files.read files.write",
          });
          assert.deepInclude(detail("access.role.updated"), {
            added: "console.send",
            removed: "files.write",
          });
        }),
      ),
  );

  it.effect(
    "keeps one millisecond's entries in the order they were written, whatever their IDs",
    () =>
      TestAccess.world(({ admin, org }) =>
        Effect.gen(function* () {
          const project = yield* TestAccess.project(org, "games");
          const unit = yield* TestAccess.unit(project, "paper");
          // Short IDs from a scrambled counter: each entry's ID sorts before the one written ahead of it.
          const written = ["aud_zt9k7m", "aud_k7m4t9", "aud_0k7m4t"] as const;
          const verbs = ["unit.start", "unit.stop", "unit.start"] as const;
          yield* TestStore.write(
            WriteSql.use((sql) =>
              Effect.forEach(
                written,
                (id, index) => sql`
                INSERT INTO history_entry
                  (id, at, organisation_id, project_id, unit_id, actor, verb, detail_json)
                VALUES (${id}, 5, ${org}, ${project}, ${unit}, 'system', ${verbs[index]},
                  ${index === 1 ? '{"reason":"Restarting."}' : "{}"})
              `,
                { concurrency: 1, discard: true },
              ),
            ),
          );
          const queries = yield* History.HistoryQueries;
          const scope = Access.unitScope(unit);
          const page = (before?: Ids.HistoryEntryId) =>
            Effect.map(queries.list(admin, { scope, before, limit: 2 }), ({ value }) => value);
          const first = yield* page();
          const rest = yield* page(first.nextBefore ?? undefined);
          assert.deepStrictEqual(
            [...first.items, ...rest.items].map((entry): string => entry.id),
            [...written].reverse(),
          );
          const { value: restarts } = yield* queries.list(admin, {
            scope,
            search: "restart",
            limit: 50,
          });
          assert.deepStrictEqual(
            restarts.items.map((entry): string => entry.id),
            ["aud_0k7m4t", "aud_k7m4t9"],
            "a start right after a restart's stop is part of the restart",
          );
        }).pipe(Effect.provide(History.layer)),
      ),
  );

  it.effect(
    "journals token lifecycle on the node without recording secrets or exposing it to Node Viewer",
    () =>
      TestAccess.world(({ admin }) =>
        Effect.gen(function* () {
          const tokens = yield* Tokens;
          const grants: ReadonlyArray<Access.TokenGrant> = [
            { scope: Access.NODE_SCOPE, roleId: Access.NODE_VIEWER_ROLE_ID },
          ];
          const { token, secret } = yield* tokens.mint(admin, {
            expiresAt: null,
            name: "laptop",
            grants,
          });
          yield* tokens.update(admin, token.id, { name: "new name" });
          yield* tokens.revoke(admin, token.id);
          const rows = yield* changes(admin, Access.NODE_SCOPE);
          assert.sameMembers(
            rows.map((row) => row.verb),
            ["access.token.created", "access.token.updated", "access.token.revoked"],
          );
          assert.isTrue(rows.every((row) => row.detail["tokenId"] === token.id));
          const leaked =
            yield* TestAccess.select`SELECT id FROM history_entry WHERE instr(detail_json, ${secret}) > 0`;
          assert.isEmpty(leaked);
          yield* TestAccess.staff(admin, "viewer", Access.NODE_VIEWER_ROLE_ID);
          const accounts = yield* changes(admin, Access.NODE_SCOPE);
          assert.isTrue(accounts.some((row) => row.verb === "person.created"));
          const limited = yield* TestAccess.agent(admin, grants);
          const hidden = yield* changes(limited, Access.NODE_SCOPE);
          assert.isEmpty(hidden);
        }),
      ),
  );
});
