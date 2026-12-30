import { Access, NodeStatusSnapshot, ReadinessCheck } from "@alloco/contract";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as TestStore from "#store/TestStore.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";
import { gatewayVerdict } from "#units/UnitReadinessTracker.ts";

import {
  answers,
  answersProblem,
  as,
  inviteBob,
  jsonText,
  signIn,
  withApi,
  withSeed,
  mint,
} from "./TestHttp.ts";

const decodeChecks = Schema.decodeUnknownEffect(
  Schema.Struct({ checks: Schema.Array(ReadinessCheck) }),
);
const Loose = Schema.Record(Schema.String, Schema.Unknown);

layer(TestStore.platform, { buildPerTest: true })("health", (it) => {
  it.effect(
    "keeps live for liveness and answers ready only while the engine does",
    withApi(function* ({ send }) {
      const ready = yield* send("/api/ready");
      assert.strictEqual(ready.status, 200);
      assert.deepInclude(ready.json, { status: "ready", version: "0.0.0", buildId: "0.0.0" });
      const readyChecks = yield* decodeChecks(ready.json);
      assert.deepStrictEqual(
        readyChecks.checks.map((check) => [check.name, check.ready, check.detail]),
        [
          ["store", true, "Database readable"],
          ["engine", true, "containerd answers"],
          ["gateway", true, "No managed gateway"],
        ],
        "to anyone who asks: no engine version, and nothing of what the gateway serves",
      );

      yield* TestLifecycle.engineDown;
      const live = yield* send("/api/live");
      assert.strictEqual(live.status, 200, "liveness says nothing of the engine");
      const down = yield* send("/api/ready");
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

      yield* TestLifecycle.engineUp;
      const back = yield* send("/api/ready");
      assert.strictEqual(back.status, 200);
    }),
  );

  it.effect(
    "tells the updater of an older release at /v1/ready, and serves nothing else there",
    withApi(function* ({ send }) {
      const ready = yield* send("/v1/ready");
      assert.strictEqual(ready.status, 200);
      assert.deepInclude(ready.json, { status: "ready", version: "0.0.0", buildId: "0.0.0" });
      yield* TestLifecycle.engineDown;
      const down = yield* send("/v1/ready");
      assert.strictEqual(down.status, 503);
      const { checks } = yield* decodeChecks(down.json);
      assert.isTrue(checks.some(({ name, ready }) => name === "engine" && !ready));
      const live = yield* send("/v1/live");
      assert.strictEqual(live.status, 404);
    }),
  );

  it.effect(
    "tells a member, and a token granted a role, whether the node is up and about how much room it has",
    withSeed(function* ({ send, cookie, second }) {
      const membership = yield* inviteBob(send, cookie, Access.unitScope(second.id));
      const bob = yield* signIn(send, "bob");
      yield* TestLifecycle.engineHost(6, 6000);
      const tokenOf = (owner: string, grants: ReadonlyArray<Access.TokenGrant>) =>
        mint(send, owner, grants);
      const token = yield* tokenOf(bob, [
        { scope: Access.unitScope(second.id), roleId: Access.VIEWER_ROLE_ID },
      ]);
      const bare = yield* tokenOf(bob, []);
      const adminBare = yield* tokenOf(cookie, []);
      const statusAs = (who: { readonly cookie?: string; readonly bearer?: string }) =>
        send("/api/node/status", who).pipe(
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
      yield* answersProblem(send("/api/node/status"), 401);
      for (const { secret } of [bare, adminBare]) {
        yield* answersProblem(send("/api/node/status", { bearer: secret }), 403);
      }

      yield* TestLifecycle.engineDown;
      const down = yield* statusAs({ bearer: token.secret });
      assert.deepInclude(down.status, { engineUp: false, gatewayUp: true, degraded: true });
      assert.deepInclude(down.status.headroom, { cpuMillis: null, memoryMiB: null });

      yield* answers(send.delete(`/api/memberships/${membership.id}`, cookie), 204);
      const outside = yield* signIn(send, "bob");
      yield* answersProblem(send.get("/api/node/status", outside), 403);
      yield* answersProblem(send("/api/node/status", { bearer: token.secret }), 403);
    }),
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
  };
  const container = (state: "unmanaged" | "missing" | "running" | "restarting") => ({
    state,
    image: null,
    startedAt: null,
    lastRestart: null,
    restartsHeldSince: null,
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
        "No configuration applied yet. The gateway refused it. The node's log says why.",
        "No configuration applied yet (unreachable)",
        "Serving configuration, rejected",
        "Serving configuration",
      ],
    );
  });

  it.each(["admin", "anyone"] as const)(
    "tells %s which port is taken, and what to do",
    (reader) => {
      const refusedFor = (detail: string) =>
        gatewayVerdict(
          container("running"),
          { ...idle, lastError: { tag: "CaddyRejected", detail, at: 1 } },
          reader,
        ).detail;
      assert.strictEqual(
        refusedFor(
          "loading config: loading new config: http app module: start: listening on :443: listen tcp :443: bind: address already in use",
        ),
        "No configuration applied yet. Port 443 (TCP) is used by another process on this host. " +
          "Find it with `ss -tanp 'sport = :443'` and stop it. Alloco keeps trying.",
      );
      assert.include(
        refusedFor("starting HTTP/3 QUIC listener: listen udp :443: bind: address already in use"),
        "Port 443 (UDP) is used by another process on this host. Find it with `ss -uanp",
      );
    },
  );
});
