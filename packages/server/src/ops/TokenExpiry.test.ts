import { Access } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { Authenticator } from "#access/Authenticator.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Tokens } from "#access/Tokens.ts";
import * as TestStore from "#store/TestStore.ts";

import * as AlertQueries from "./AlertQueries.ts";
import { pass } from "./TokenExpiry.ts";

const DAY = Duration.toMillis(Duration.days(1));

layer(TestStore.platform, { buildPerTest: true })("ops/TokenExpiry", (it) => {
  it.effect("warns only a token's owner, until it is extended or revoked", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const authenticator = yield* Authenticator;
        // Sessions end over the weeks the clock moves, so each reader signs in again.
        const signIn = (username: string) =>
          Effect.map(
            authenticator.login(username, TestAccess.PASSWORD),
            ({ principal }) => principal,
          );
        const open = (principal: Principal) =>
          Effect.map(
            AlertQueries.list(principal, { state: "open", limit: 50 }),
            ({ value }) => value.items,
          );
        const finds = Effect.fnUntraced(function* (
          principal: Principal,
          expected: ReadonlyArray<string>,
        ) {
          const found = yield* open(principal);
          const told = found.map(({ kind, detail }) => `${kind} ${detail["token"]}`);
          assert.sameMembers(told, [...expected]);
        });
        const scope = Access.orgScope(org);
        const ada = yield* TestAccess.join(admin, "ada", scope, Access.VIEWER_ROLE_ID);
        yield* TestAccess.join(admin, "bob", scope, Access.OWNER_ROLE_ID);
        const now = yield* Clock.currentTimeMillis;
        const inDays = (days: number) => DateTime.makeUnsafe(now + days * DAY);
        const mint = (name: string, days: number) =>
          Effect.map(
            tokens.mint(ada.principal, {
              name,
              grants: [],
              followsOwner: true,
              expiresAt: inDays(days),
            }),
            ({ token }) => token.id,
          );
        const deploy = yield* mint("deploy", 30);
        const backup = yield* mint("backup", 30);
        const ci = yield* mint("ci", 30);
        yield* mint("brief", 3);
        yield* pass;
        yield* finds(ada.principal, []);

        yield* TestClock.adjust("24 days");
        const asAda = yield* signIn("ada");
        const asBob = yield* signIn("bob");
        yield* pass;
        yield* pass;
        yield* finds(asAda, [
          "token_expiring backup",
          "token_expiring ci",
          "token_expiring deploy",
        ]);
        yield* finds(asBob, []);
        yield* finds({ kind: "token", id: deploy }, []);
        const { value: bell } = yield* AlertQueries.notifications(asAda, org);
        assert.strictEqual(bell.unseen, 3);
        const [warning] = yield* open(asAda);
        assert.strictEqual(warning?.occurrences, 1);
        if (warning === undefined) return;
        const byBob = yield* TestAccess.refusal(AlertQueries.acknowledge(asBob, warning.id));
        assert.strictEqual(byBob, "NotFound");

        yield* tokens.update(asAda, deploy, { expiresAt: inDays(90) });
        yield* tokens.revoke(asAda, ci);
        yield* finds(asAda, ["token_expiring backup"]);
        yield* tokens.update(asAda, backup, { expiresAt: inDays(29) });
        yield* pass;
        yield* finds(asAda, ["token_expiring backup"]);
        const [moved] = yield* open(asAda);
        assert.strictEqual(moved?.detail["expiresAt"], DateTime.formatIso(inDays(29)));
        if (moved === undefined) return;
        yield* AlertQueries.resolve(asAda, moved.id);
        yield* pass;
        yield* finds(asAda, []);

        yield* TestClock.adjust("6 days");
        const later = yield* signIn("ada");
        yield* pass;
        yield* finds(later, ["token_expired backup"]);
        yield* tokens.revoke(later, backup);
        yield* pass;
        yield* finds(later, []);

        // The node was off for weeks while a token it had warned about expired.
        yield* tokens.mint(later, {
          name: "away",
          grants: [],
          followsOwner: true,
          expiresAt: inDays(40),
        });
        yield* TestClock.adjust("4 days");
        yield* pass;
        const before = yield* signIn("ada");
        yield* finds(before, ["token_expiring away"]);
        yield* TestClock.adjust("20 days");
        yield* pass;
        const after = yield* signIn("ada");
        yield* finds(after, ["token_expired away"]);
      }),
    ),
  );
});
