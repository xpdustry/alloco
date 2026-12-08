import { Access, Catalog, ReadinessCheck } from "@alloco/contract";
import { assert, describe, it, layer } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { gatewayVerdict, heldGatewayCheck } from "#lifecycle/Readiness.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import { as, Created, harness, inviteBob, Pending, signIn } from "./TestHttp.ts";

const decodeChecks = Schema.decodeUnknownEffect(
  Schema.Struct({ checks: Schema.Array(ReadinessCheck) }),
);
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
          readyChecks.checks.map((check) => [check.name, check.ready]),
          [
            ["store", true],
            ["engine", true],
            ["gateway", true],
          ],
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

  it.effect("reads Node Health through a node admin's token once its owner allows it", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const cookie = yield* signIn(send);
        const tokenOf = (owner: string) =>
          send("/v1/me/tokens", {
            method: "POST",
            cookie: owner,
            json: { name: "agent", grants: [] },
          }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
        const agent = yield* tokenOf(cookie);
        const asked = yield* send("/v1/node/health", { bearer: agent.secret });
        assert.strictEqual(asked.status, 202);
        const { requestId } = yield* as(Pending)(asked.json);
        const decided = yield* send(`/v1/requests/${requestId}/decisions`, {
          method: "POST",
          cookie,
          json: { decision: "allow_once" },
        });
        assert.strictEqual(decided.status, 200);
        const read = (approval?: string) =>
          send("/v1/node/health", {
            bearer: agent.secret,
            headers: approval === undefined ? {} : { "x-alloco-approval": approval },
          });
        const allowed = yield* read(requestId);
        assert.strictEqual(allowed.status, 200);
        yield* decodeReport(allowed.json);
        const spent = yield* read(requestId);
        assert.strictEqual(spent.status, 403, "an allow-once is spent once");

        yield* inviteBob(send, cookie, Access.orgScope(org));
        const bob = yield* signIn(send, "bob");
        const theirs = yield* tokenOf(bob);
        const refused = yield* send("/v1/node/health", { bearer: theirs.secret });
        assert.strictEqual(refused.status, 403, "only a node admin's token may ask");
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
