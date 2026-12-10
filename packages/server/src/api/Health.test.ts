import { Access, Catalog, NodeStatusSnapshot, ReadinessCheck } from "@alloco/contract";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { gatewayVerdict, heldGatewayCheck } from "#lifecycle/Readiness.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  as,
  Created,
  forbidden,
  harness,
  inviteBob,
  jsonText,
  seed,
  signIn,
} from "./TestHttp.ts";

const decodeChecks = Schema.decodeUnknownEffect(
  Schema.Struct({ checks: Schema.Array(ReadinessCheck) }),
);
const Loose = Schema.Record(Schema.String, Schema.Unknown);
const decodeReport = Schema.decodeUnknownEffect(
  Schema.Struct({ report: Catalog.NodeHealthReport }),
);

layer(TestStore.platform, { buildPerTest: true })("health", (it) => {
  it.effect("keeps healthz for liveness and answers readyz only while the engine does", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const ready = yield* send("/v1/readyz");
        assert.strictEqual(ready.status, 200);
        assert.deepInclude(ready.json, { status: "ready", version: "0.0.0", buildId: "0.0.0" });
        const readyChecks = yield* decodeChecks(ready.json);
        assert.deepStrictEqual(
          readyChecks.checks.map((check) => [check.name, check.ready, check.detail]),
          [
            ["store", true, "Database readable"],
            ["engine", true, "Docker answers"],
            ["gateway", true, "No managed gateway"],
          ],
          "to anyone who asks: no Docker version, and nothing of what the gateway serves",
        );

        yield* TestLifecycle.engineDown;
        const live = yield* send("/v1/healthz");
        assert.strictEqual(live.status, 200, "liveness says nothing of the engine");
        const down = yield* send("/v1/readyz");
        assert.strictEqual(down.status, 503);
        assert.strictEqual(down.headers["content-type"], "application/problem+json");
        assert.deepInclude(down.json, { type: "https://alloco.dev/problems/not-ready" });
        const downChecks = yield* decodeChecks(down.json);
        assert.deepStrictEqual(
          downChecks.checks.map((check) => [check.name, check.ready]),
          [
            ["store", true],
            ["engine", false],
            ["gateway", true],
          ],
        );

        yield* TestLifecycle.engineUp(true);
        const rootless = yield* send("/v1/readyz");
        assert.strictEqual(rootless.status, 503, "a rootless daemon is no engine alloco can use");
        yield* TestLifecycle.engineUp(false);
        const back = yield* send("/v1/readyz");
        assert.strictEqual(back.status, 200);
      }),
    ),
  );

  it.effect("leads Node Health with readiness as it is now, never a stored snapshot", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const cookie = yield* signIn(send);
        const readinessOf = Effect.fn("readinessOf")(function* () {
          const sent = yield* send("/v1/node/health", { cookie });
          assert.strictEqual(sent.status, 200);
          const { report } = yield* decodeReport(sent.json);
          return report.checks[0];
        });
        const ready = yield* readinessOf();
        assert.include(ready, { id: "readiness", status: "pass", fix: null });
        yield* TestLifecycle.engineDown;
        const down = yield* readinessOf();
        assert.include(down, { id: "readiness", status: "degraded" });
        assert.include(down?.found, "engine: ");
      }),
    ),
  );

  it.effect("shows the gateway overlay's state as it is now, right after a sync", () => {
    const overlay = { current: Option.none<string>() };
    return TestLifecycle.world(
      () =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const overlayCheck = Effect.fn("overlayCheck")(function* () {
            const sent = yield* send("/v1/node/health", { cookie });
            const { report } = yield* decodeReport(sent.json);
            const found = report.checks.filter((check) => check.id === "gateway-overlay");
            assert.lengthOf(found, 1);
            return found[0];
          });
          const none = yield* overlayCheck();
          assert.include(none, { status: "pass" });
          // No probe runs in between: the sync alone changes what Node › Health says.
          overlay.current = Option.some('{"apps": ');
          const synced = yield* send("/v1/node/gateway/reconcile", { method: "POST", cookie });
          assert.strictEqual(synced.status, 200);
          const refused = yield* overlayCheck();
          assert.include(refused, { status: "degraded" });
          assert.include(refused?.found, "it is not valid JSON");
          overlay.current = Option.none();
          yield* send("/v1/node/gateway/reconcile", { method: "POST", cookie });
          const removed = yield* overlayCheck();
          assert.include(removed, {
            status: "pass",
            found: "No gateway-overlay.json",
          });
        }),
      {
        readOverlay: Effect.sync(() =>
          Option.map(overlay.current, (text) => new TextEncoder().encode(text)),
        ),
      },
    );
  });

  it.effect("reads Node Health with Node read, a token's within its owner's", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const cookie = yield* signIn(send);
        const tokenOf = (owner: string, grants: ReadonlyArray<Access.TokenGrant>) =>
          send("/v1/me/tokens", {
            method: "POST",
            cookie: owner,
            json: { name: "agent", grants },
          }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
        const bare = yield* tokenOf(cookie, []);
        const refusal = yield* forbidden(send("/v1/node/health", { bearer: bare.secret }));
        assert.deepStrictEqual(refusal.missing, [
          { kind: "level", category: "node", level: "read", scope: Access.NODE_SCOPE },
        ]);
        assert.isString(refusal.extendUrl, "its owner holds Node read");
        const reader = yield* tokenOf(cookie, [
          { scope: Access.NODE_SCOPE, category: "node", level: "read" },
        ]);
        yield* answers(send("/v1/node/health", { bearer: reader.secret }), 200);

        yield* inviteBob(send, cookie, Access.orgScope(org));
        const bob = yield* signIn(send, "bob");
        yield* answersProblem(send("/v1/node/health", { cookie: bob }), 403);
        const theirs = yield* tokenOf(bob, []);
        const theirRefusal = yield* forbidden(send("/v1/node/health", { bearer: theirs.secret }));
        assert.isUndefined(theirRefusal.extendUrl, "Bob holds no Node read to hand on");
      }),
    ),
  );

  it.effect(
    "tells a member, and a token granted a role, whether the node is up and about how much room it has",
    () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { second } = yield* seed(send, cookie, org);
          const membership = yield* inviteBob(send, cookie, Access.unitScope(second.id));
          const bob = yield* signIn(send, "bob");
          yield* TestLifecycle.engineHost(6, 6000);
          const tokenOf = (owner: string, grants: ReadonlyArray<Access.TokenGrant>) =>
            send("/v1/me/tokens", {
              method: "POST",
              cookie: owner,
              json: { name: "reader", grants },
            }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
          const token = yield* tokenOf(bob, [
            { scope: Access.unitScope(second.id), roleId: Access.VIEWER_ROLE_ID },
          ]);
          const bare = yield* tokenOf(bob, []);
          const adminBare = yield* tokenOf(cookie, []);
          const statusAs = (who: { readonly cookie?: string; readonly bearer?: string }) =>
            send("/v1/node/status", who).pipe(
              Effect.flatMap((sent) => {
                assert.strictEqual(sent.status, 200);
                return Effect.map(as(NodeStatusSnapshot)(sent.json), ({ status }) => ({
                  status,
                  json: sent.json,
                }));
              }),
            );

          const admin = yield* statusAs({ cookie });
          assert.deepInclude(admin.status, { engineUp: true, gatewayUp: true, degraded: false });
          assert.deepInclude(
            admin.status.headroom,
            { cpuMillis: 4000, memoryMiB: 4096 },
            "6 CPUs and 6000 MiB free are told as the doubling step below them, never to the unit",
          );
          assert.include(
            Arr.map(Arr.range(0, 30), (power) => 1024 * 2 ** power),
            admin.status.headroom.diskMiB,
          );
          for (const who of [{ cookie: bob }, { bearer: token.secret }]) {
            const seen = yield* statusAs(who);
            assert.deepStrictEqual(
              { ...seen.status, observedAt: null },
              { ...admin.status, observedAt: null },
              "a member with one server, and a token granted a role on it, read what the admin reads",
            );
            const { status: raw } = yield* as(Schema.Struct({ status: Loose }))(seen.json);
            assert.deepStrictEqual(
              Object.keys(raw).toSorted(),
              ["checkedAt", "degraded", "engineUp", "gatewayUp", "headroom", "observedAt"],
              "no check's title, finding or fix, no organisation",
            );
            const text = yield* jsonText(raw);
            assert.notInclude(text, "/", "no path");
          }
          yield* answersProblem(send("/v1/node/status"), 401);
          for (const { secret } of [bare, adminBare]) {
            yield* answersProblem(send("/v1/node/status", { bearer: secret }), 403);
          }

          yield* TestLifecycle.engineDown;
          const down = yield* statusAs({ bearer: token.secret });
          assert.deepInclude(down.status, { engineUp: false, gatewayUp: true, degraded: true });
          assert.deepInclude(down.status.headroom, { cpuMillis: null, memoryMiB: null });

          yield* answers(
            send(`/v1/memberships/${membership.id}`, { method: "DELETE", cookie }),
            204,
          );
          const outside = yield* signIn(send, "bob");
          yield* answersProblem(send("/v1/node/status", { cookie: outside }), 403);
          yield* answersProblem(send("/v1/node/status", { bearer: token.secret }), 403);
        }),
      ),
  );
});

describe("gateway readiness", () => {
  const idle = {
    desiredRevision: null,
    desiredHash: null,
    appliedRevision: null,
    appliedHash: null,
    checkedAt: null,
    unreachableSince: null,
    answeringSince: null,
    lastAppliedAt: null,
    lastError: null,
    failures: 0,
    fenced: { addresses: 0, hostnames: 0 },
    overlay: { state: "none" as const, detail: null },
  };
  const container = (state: "unmanaged" | "missing" | "running" | "restarting") => ({
    state,
    image: null,
    startedAt: null,
    lastRestart: null,
    restartsHeldSince: null,
  });

  it("asks nothing of an unmanaged gateway", () => {
    assert.isTrue(gatewayVerdict(container("unmanaged"), idle).ready);
  });

  it("says what waits for the gateway to drop old routes, without failing on it", () => {
    const fenced = {
      ...idle,
      appliedRevision: 3,
      desiredRevision: 4,
      fenced: { addresses: 2, hostnames: 1 },
    };
    assert.deepInclude(gatewayVerdict(container("running"), fenced), {
      ready: true,
      detail:
        "Serving configuration 3, pending. 2 addresses and 1 domain can't be reused until the " +
        "gateway drops their old routes",
    });
    assert.deepInclude(
      gatewayVerdict(container("unmanaged"), { ...idle, fenced: { addresses: 1, hostnames: 0 } }),
      {
        ready: true,
        detail:
          "No managed gateway. 1 address can't be reused until the gateway drops its old route",
      },
    );
  });

  it("waits for a managed gateway's container and its first config", () => {
    assert.include(gatewayVerdict(container("missing"), idle), {
      ready: false,
      detail: "Gateway container is missing",
    });
    assert.include(gatewayVerdict(container("restarting"), idle), { ready: false });
    const refused = {
      ...idle,
      lastError: { tag: "CaddyRefused", detail: "bad config", at: 1 },
      failures: 1,
    };
    assert.include(gatewayVerdict(container("running"), refused), {
      ready: false,
      detail: "No configuration applied yet. bad config",
    });
    assert.deepInclude(
      gatewayVerdict(container("running"), { ...refused, appliedRevision: 3, desiredRevision: 4 }),
      { ready: true, detail: "Serving configuration 3, pending: bad config" },
      "a later refused revision leaves the last good one serving, and says it is behind",
    );
  });

  it("tells anyone the gateway's state, and nothing an error, a count or a revision would say", () => {
    const anyone = (
      state: Parameters<typeof container>[0],
      sync: Parameters<typeof gatewayVerdict>[1],
    ) => gatewayVerdict(container(state), sync, "anyone").detail;
    const refused = {
      ...idle,
      lastError: { tag: "CaddyRejected", detail: "play.rivals.example: bad route", at: 1 },
      fenced: { addresses: 2, hostnames: 1 },
    };
    assert.deepStrictEqual(
      [
        anyone("unmanaged", refused),
        anyone("missing", refused),
        anyone("running", idle),
        anyone("running", refused),
        anyone("running", { ...refused, unreachableSince: 0 }),
        anyone("running", { ...refused, appliedRevision: 3, desiredRevision: 4 }),
        anyone("running", {
          ...idle,
          desiredRevision: 3,
          desiredHash: "h3",
          appliedRevision: 3,
          appliedHash: "h3",
          checkedAt: 5,
        }),
      ],
      [
        "No managed gateway",
        "Gateway container is missing",
        "No configuration applied yet",
        "No configuration applied yet (rejected)",
        "No configuration applied yet (unreachable)",
        "Serving configuration, rejected",
        "Serving configuration",
      ],
    );
  });

  it("says a serving gateway is in step, or how it is not", () => {
    const synced = {
      ...idle,
      desiredRevision: 3,
      desiredHash: "h3",
      appliedRevision: 3,
      appliedHash: "h3",
      checkedAt: 5,
    };
    assert.deepInclude(gatewayVerdict(container("running"), synced), {
      ready: true,
      detail: "Serving configuration 3",
    });
    assert.deepInclude(
      gatewayVerdict(container("running"), {
        ...synced,
        unreachableSince: 0,
        lastError: { tag: "CaddyOffline", detail: "no answer", at: 9 },
      }),
      {
        ready: true,
        detail: "Serving configuration 3, unreachable since 1970-01-01T00:00:00.000Z: no answer",
      },
    );
    assert.deepInclude(
      gatewayVerdict(container("running"), {
        ...synced,
        desiredRevision: 4,
        desiredHash: "h4",
        lastError: { tag: "CaddyRejected", detail: "bad route", at: 9 },
      }),
      { ready: true, detail: "Serving configuration 3, rejected: bad route" },
    );
  });

  it("reports a gateway alloco stopped restarting as degraded, without failing readiness", () => {
    const serving = { ...idle, appliedRevision: 3, unreachableSince: 0 };
    assert.deepStrictEqual(heldGatewayCheck(container("running"), serving, 60_000), []);
    const held = { ...container("running"), restartsHeldSince: DateTime.makeUnsafe(840_000) };
    assert.isTrue(gatewayVerdict(held, serving).ready);
    const [check] = heldGatewayCheck(held, serving, 900_000);
    assert.deepInclude(check, {
      id: "gateway-admin",
      status: "degraded",
      found:
        "The gateway's admin socket has answered nothing since 1970-01-01T00:00:00.000Z. alloco " +
        "restarted the gateway 3 times in a row, then stopped at 1970-01-01T00:14:00.000Z.",
    });
    assert.include(check?.fix ?? "", "Sync gateway");
  });
});
