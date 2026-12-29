import { Access, type Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import { Memberships } from "#access/Memberships.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { Roles } from "#access/Roles.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Tokens } from "#access/Tokens.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as HistoryQueries from "./HistoryQueries.ts";

const changes = Effect.fn("AccessHistoryTest.changes")(function* (
  principal: Principal,
  scope: Access.Scope,
  search?: string,
) {
  const { value } = yield* HistoryQueries.list(principal, {
    scope,
    category: "access",
    search,
    limit: 50,
  });
  return value.items;
});

const verbsOf = (rows: Effect.Success<ReturnType<typeof changes>>) => rows.map(({ verb }) => verb);

layer(TestStore.platform, { buildPerTest: true })("access/AccessHistory", (it) => {
  it.effect("files an invitation and its acceptance, never its code, for who may see members", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const one = yield* TestAccess.project(org, "games");
        const two = yield* TestAccess.project(org, "services");
        const scope = Access.orgScope(org);
        const { code, invite } = yield* memberships.createInvite(admin, {
          scope: Access.projectScope(one),
          additionalScopes: [Access.projectScope(two)],
          role: Access.VIEWER_ROLE_ID,
        });
        const { person } = yield* memberships.acceptInvite(Redacted.make(code), {
          kind: "new",
          username: "sara",
          password: TestAccess.PASSWORD,
        });
        const [accepted, created] = yield* changes(admin, scope);
        assert.strictEqual(created?.verb, "access.invite.created");
        assert.strictEqual(accepted?.verb, "access.invite.accepted");
        assert.strictEqual(accepted?.actor, `person:${person.id}`);
        assert.deepInclude(accepted?.detail, {
          inviteId: invite.id,
          places: "xpdustry / games, xpdustry / services",
        });
        const leaked =
          yield* TestAccess.select`SELECT id FROM history_entry WHERE instr(detail_json, ${code}) > 0`;
        assert.isEmpty(leaked);
        const limited = yield* TestAccess.agent(admin, [{ scope, permission: "settings.read" }]);
        const hidden = yield* changes(limited, scope);
        assert.isEmpty(hidden);
      }),
    ),
  );

  it.effect("files a role by its permissions, and a membership by the person it is about", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const roles = yield* Roles;
        const scope = Access.orgScope(org);
        const made = yield* roles.create(admin, org, {
          name: "Keeper",
          permissions: ["files.write", "console.read"],
        });
        yield* roles.update(admin, org, made.id, {
          name: "Keeper",
          permissions: ["console.send", "files.read"],
          revision: made.revision,
        });
        const [updated, created] = yield* changes(admin, scope, "Keeper");
        assert.deepInclude(created?.detail, { permissions: "console.read files.read files.write" });
        assert.deepInclude(updated?.detail, { added: "console.send", removed: "files.write" });

        const { person } = yield* TestAccess.staff(admin, "sara", Access.NODE_VIEWER_ROLE_ID);
        const grant = yield* memberships.grant(admin, { scope, person: person.id, role: made.id });
        yield* memberships.remove(admin, grant.id);
        const rows = yield* changes(admin, scope, "sara");
        assert.deepStrictEqual(verbsOf(rows), ["access.member.removed", "access.member.granted"]);
        assert.isTrue(
          rows.every((row) => row.detail["member"] === "sara" && row.actorName?.name === "piper"),
        );
      }),
    ),
  );

  it.effect(
    "pages one millisecond's entries in the order they were written, whatever their IDs",
    () =>
      TestAccess.world(({ admin, org }) =>
        Effect.gen(function* () {
          const project = yield* TestAccess.project(org, "games");
          const unit = yield* TestAccess.unit(project, "paper");
          const written = ["aud_zt9k7m", "aud_k7m4t9", "aud_0k7m4t"] as const;
          yield* TestStore.write(
            WriteSql.use((sql) =>
              Effect.forEach(
                written,
                (id) => sql`
                INSERT INTO history_entry
                  (id, at, organisation_id, project_id, unit_id, actor, verb, detail_json)
                VALUES (${id}, 5, ${org}, ${project}, ${unit}, 'system', 'unit.start', '{}')
              `,
                { concurrency: 1, discard: true },
              ),
            ),
          );
          const page = (before?: Ids.HistoryEntryId) =>
            HistoryQueries.list(admin, { scope: Access.unitScope(unit), before, limit: 2 });
          const { value: first } = yield* page();
          const { value: rest } = yield* page(first.nextBefore ?? undefined);
          assert.deepStrictEqual(
            [...first.items, ...rest.items].map((entry): string => entry.id),
            written.toReversed(),
          );
        }),
      ),
  );

  it.effect("files a token's life on the node, without its secret, hidden from a node viewer", () =>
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
        assert.deepStrictEqual(verbsOf(rows), [
          "access.token.revoked",
          "access.token.updated",
          "access.token.created",
        ]);
        const leaked =
          yield* TestAccess.select`SELECT id FROM history_entry WHERE instr(detail_json, ${secret}) > 0`;
        assert.isEmpty(leaked);
        const limited = yield* TestAccess.agent(admin, grants);
        const hidden = yield* changes(limited, Access.NODE_SCOPE);
        assert.isEmpty(hidden);
      }),
    ),
  );
});
