import { Access, type Alerts as Wire } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { Authenticator } from "#access/Authenticator.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Tokens } from "#access/TokenService.ts";
import * as TestStore from "#store/TestStore.ts";

import { AlertQueries, layer as alertQueries } from "./AlertQueries.ts";
import * as TokenExpiry from "./TokenExpiry.ts";

const DAY = Duration.toMillis(Duration.days(1));

/** What a reader finds open: each alert's kind and the token it names, oldest token first. */
const openFor = (queries: AlertQueries["Service"], principal: Principal) =>
  Effect.map(queries.list(principal, { state: "open", limit: 50 }), ({ value }) =>
    Arr.map(
      Arr.filter(value.items, (alert: Wire.Alert) => alert.kind.startsWith("token_")),
      (alert) => [alert.kind, alert.detail["token"]] as const,
    ).toSorted(([, a], [, b]) => String(a).localeCompare(String(b))),
  );

layer(TestStore.platform, { buildPerTest: true })("ops/TokenExpiry", (it) => {
  it.effect("warns a token's owner before it expires and once it has, and nobody else", () =>
    TestAccess.world(({ admin, org, published }) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const authenticator = yield* Authenticator;
        // Sessions lapse over the weeks the clock moves: each reader signs in again.
        const signIn = (username: string) =>
          Effect.map(
            authenticator.login(username, TestAccess.PASSWORD),
            (session) => session.principal,
          );
        const queries = yield* AlertQueries.pipe(Effect.provide(alertQueries));
        const watch = yield* TokenExpiry.TokenExpiry.pipe(Effect.provide(TokenExpiry.layer));
        const ada = yield* TestAccess.join(
          admin,
          "ada",
          Access.orgScope(org),
          Access.VIEWER_ROLE_ID,
        );
        const bob = yield* TestAccess.join(
          admin,
          "bob",
          Access.orgScope(org),
          Access.OWNER_ROLE_ID,
        );
        const minted = yield* Clock.currentTimeMillis;
        const mint = (name: string, days: number) =>
          Effect.map(
            tokens.mint(ada.principal, {
              name,
              grants: [],
              followsOwner: true,
              expiresAt: DateTime.makeUnsafe(minted + days * DAY),
            }),
            ({ token }) => token,
          );
        const deploy = yield* mint("deploy", 30);
        yield* mint("backup", 30);
        const ci = yield* mint("ci", 30);
        // Minted to live a few days: whoever minted it knows when it ends.
        yield* mint("brief", 3);
        const asDeploy: Principal = { kind: "token", id: deploy.id };

        yield* watch.pass;
        const early = yield* openFor(queries, ada.principal);
        assert.deepStrictEqual(early, [], "a month away");

        yield* TestClock.adjust("24 days");
        const [asAda, asBob, asAdmin] = yield* Effect.all(
          [signIn("ada"), signIn("bob"), signIn(TestAccess.ADMIN.username)],
          { concurrency: 1 },
        );
        yield* watch.pass;
        yield* watch.pass;
        const warned = yield* openFor(queries, asAda);
        assert.deepStrictEqual(warned, [
          ["token_expiring", "backup"],
          ["token_expiring", "ci"],
          ["token_expiring", "deploy"],
        ]);
        const { value: listed } = yield* queries.list(asAda, { limit: 50 });
        const warning = Arr.findFirst(listed.items, (alert) => alert.detail["token"] === "deploy");
        assert.isTrue(warning._tag === "Some");
        if (warning._tag !== "Some") return;
        assert.deepStrictEqual(
          [warning.value.scope, warning.value.severity, warning.value.occurrences],
          [`person:${ada.person.id}`, "warning", 1],
          "on her own account, raised once however often it is checked",
        );
        const toBob = yield* openFor(queries, asBob);
        const toAdmin = yield* openFor(queries, asAdmin);
        const toDeploy = yield* openFor(queries, asDeploy);
        const { value: bobs } = yield* queries.list(asAda, {
          scope: `person:${bob.person.id}`,
          state: "open",
          limit: 50,
        });
        assert.deepStrictEqual(toBob, [], "her owner reads none");
        assert.deepStrictEqual(toAdmin, [], "nor does the node's admin");
        assert.deepStrictEqual(
          toDeploy,
          [["token_expiring", "deploy"]],
          "a token reads only its own",
        );
        assert.deepStrictEqual(bobs.items, [], "nor anyone else's account");

        const byToken = yield* TestAccess.refusal(queries.acknowledge(asDeploy, warning.value.id));
        const byBob = yield* TestAccess.refusal(queries.acknowledge(asBob, warning.value.id));
        const acknowledged = yield* queries.acknowledge(asAda, warning.value.id);
        assert.deepStrictEqual(
          [byToken, byBob, acknowledged.acknowledgedBy],
          ["Forbidden", "NotFound", `person:${ada.person.id}`],
          "only its owner, signed in, changes it",
        );

        // A new expiry still within the warning warns afresh, however the old one was read.
        const { value: beforeMove } = yield* queries.list(asAda, { state: "open", limit: 50 });
        const backupWarned = Arr.filter(beforeMove.items, (a) => a.detail["token"] === "backup");
        yield* Effect.forEach(backupWarned, (a) => queries.acknowledge(asAda, a.id), {
          concurrency: 1,
        });
        const { value: owned } = yield* tokens.list(asAda);
        const backupId = Arr.findFirst(owned, (token) => token.name === "backup");
        assert.isTrue(backupId._tag === "Some");
        if (backupId._tag !== "Some") return;
        yield* tokens.update(asAda, backupId.value.id, {
          expiresAt: DateTime.makeUnsafe(minted + 29 * DAY),
        });
        yield* watch.settleToken(backupId.value.id);
        const { value: moved } = yield* queries.list(asAda, { state: "open", limit: 50 });
        const fresh = Arr.filter(moved.items, (a) => a.detail["token"] === "backup");
        assert.deepStrictEqual(
          Arr.map(fresh, (a) => [a.acknowledgedAt, a.detail["expiresAt"]]),
          [[null, DateTime.formatIso(DateTime.makeUnsafe(minted + 29 * DAY))]],
          "a new date, a new warning to read",
        );

        // Extended, revoked, or resolved by hand: each ends its warning for good.
        const before = yield* published;
        // As the API does once the new expiry is saved.
        yield* tokens.update(asAda, deploy.id, {
          expiresAt: DateTime.makeUnsafe(minted + 90 * DAY),
        });
        yield* watch.settleToken(deploy.id);
        yield* tokens.revoke(asAda, ci.id);
        const after = yield* published;
        const { value: open } = yield* queries.list(asAda, { state: "open", limit: 50 });
        const backupWarning = Arr.findFirst(
          open.items,
          (alert) => alert.detail["token"] === "backup",
        );
        assert.isTrue(backupWarning._tag === "Some");
        if (backupWarning._tag !== "Some") return;
        yield* queries.resolve(asAda, backupWarning.value.id);
        yield* watch.pass;
        const settled = yield* openFor(queries, asAda);
        assert.deepStrictEqual(settled, []);
        assert.strictEqual(
          Arr.filter(TestAccess.since(before, after), (event) => event.startsWith("alert.changed"))
            .length,
          2,
          "her bell hears of both as they happen",
        );

        // Past its expiry, the one left warns once more that it expired.
        yield* TestClock.adjust("7 days");
        const later = yield* signIn("ada");
        yield* watch.pass;
        const lapsed = yield* openFor(queries, later);
        assert.deepStrictEqual(lapsed, [["token_expired", "backup"]]);
        const { value: expired } = yield* queries.list(later, { state: "open", limit: 50 });
        yield* Effect.forEach(expired.items, (alert) => queries.resolve(later, alert.id), {
          concurrency: 1,
        });
        yield* watch.pass;
        const told = yield* openFor(queries, later);
        assert.deepStrictEqual(told, [], "told once");
      }),
    ),
  );
});
