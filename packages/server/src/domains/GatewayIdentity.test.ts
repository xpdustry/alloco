/**
 * The Caddy sync configures only this installation's gateway: one whose admin answers with another
 * installation's config (a fresh install's, left on the host a restore replaced) is never written.
 */
import { assert, describe, it as plain, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as EffectLogger from "effect/Logger";

import * as TestAccess from "#access/TestAccess.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import { installationId } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import { CaddySync } from "./CaddySync.ts";
import * as Identity from "./DomainIdentity.ts";
import * as FakeCaddy from "./FakeCaddy.ts";
import { NOT_OURS, stateOf } from "./GatewayStatus.ts";

const ADMIN_SOCKET = Identity.adminSocketOf("ins_test");

const onGateway = Effect.fn("GatewayIdentityTest.onGateway")(function* <A, E, R>(
  test: Effect.Effect<A, E, R>,
) {
  const directory = yield* TestStore.dataDir;
  return yield* Effect.gen(function* () {
    yield* TestAccess.bootstrapped;
    const boot = yield* (yield* FakeCaddy.FakeCaddyControl).nextAttempt;
    assert.strictEqual(boot.outcome, "applied");
    return yield* test;
  }).pipe(
    TestStore.boot(
      TestCatalog.gateway({
        adminSocket: ADMIN_SOCKET,
        panelPort: 4100,
        records: new Map(),
        txt: new Map(),
        caddy: {},
        panelHostnames: [],
      }).pipe(Layer.provideMerge(TestCatalog.zone(directory, {}))),
    ),
  );
});

const foreign = `{"admin":{"listen":"unix/${ADMIN_SOCKET}","@id":"${Identity.marker("ins_other")}"},"apps":{}}`;

layer(TestStore.platform, { buildPerTest: true })("gateway identity", (it) => {
  describe("domains/CaddySync", () => {
    it.effect("names this installation in every config, and configures no other's gateway", () =>
      onGateway(
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          const installation = yield* installationId;
          const [pushed] = yield* control.applied;
          assert.deepInclude(pushed, {
            admin: { listen: `unix/${ADMIN_SOCKET}`, "@id": Identity.marker(installation) },
          });

          yield* control.tamper(foreign);
          const before = yield* control.attempts;
          const status = yield* caddySync.resync;
          const after = yield* control.attempts;
          assert.strictEqual(after, before, "nothing was sent to it");
          assert.strictEqual(status.lastError?.tag, NOT_OURS);
          assert.strictEqual(
            status.lastError?.detail,
            `installation ins_other's gateway is using ${ADMIN_SOCKET}. Check which gateway is running.`,
          );
          assert.strictEqual(stateOf(status), "pending");
          assert.isNull(status.appliedRevision);

          // Emptied by hand, a config names nobody: the next pass puts this one's back.
          yield* control.tamper("{}");
          const healed = yield* caddySync.resync;
          assert.strictEqual(stateOf(healed), "synced");
          assert.isNull(healed.lastError);
        }),
      ),
    );

    it.effect("says once that the running config has no marker, and nothing of an empty one", () =>
      onGateway(
        Effect.gen(function* () {
          const caddySync = yield* CaddySync;
          const control = yield* FakeCaddy.FakeCaddyControl;
          const warned = { count: 0 };
          const capture = EffectLogger.make(({ message }) => {
            const [first] = Array.isArray(message) ? message : [message];
            if (first === "running gateway config has no installation marker") {
              warned.count += 1;
            }
          });
          const resync = caddySync.resync.pipe(
            Effect.provideService(EffectLogger.CurrentLoggers, new Set([capture])),
          );
          const told = () => warned.count;

          // A gateway that came up empty holds nobody's config.
          yield* control.restart;
          yield* resync;
          assert.strictEqual(told(), 0);

          // Somebody's config, unmarked, that Caddy keeps refusing to replace: told once.
          yield* control.tamper('{"apps":{"http":{}}}');
          yield* control.rejectWhen(() => "refused");
          yield* resync;
          yield* resync;
          assert.strictEqual(told(), 1);
          yield* control.rejectWhen(undefined);
          const landed = yield* resync;
          assert.strictEqual(stateOf(landed), "synced");
          assert.strictEqual(told(), 1);

          // Ours again since, so the next unmarked config is news.
          yield* control.tamper("{}");
          yield* resync;
          assert.strictEqual(told(), 2);
        }),
      ),
    );
  });
});

describe("Identity.whose", () => {
  const { whose, marker } = Identity;
  plain("is foreign on another installation's label or config, and ours only on ours", () => {
    const ours = { "alloco.installation": "ins_a", "alloco.kind": "gateway" };
    const theirs = { "alloco.installation": "ins_b", "alloco.kind": "gateway" };
    const config = (installation: string) => `{"admin":{"@id":"${marker(installation)}"}}`;
    assert.deepStrictEqual(whose("ins_a", { labels: ours }), { kind: "ours" });
    assert.deepStrictEqual(whose("ins_a", { labels: theirs }), {
      kind: "foreign",
      installation: "ins_b",
    });
    assert.deepStrictEqual(whose("ins_a", { labels: {} }), { kind: "foreign", installation: null });
    assert.deepStrictEqual(whose("ins_a", { config: config("ins_a") }), { kind: "ours" });
    assert.deepStrictEqual(whose("ins_a", { config: config("ins_b") }), {
      kind: "foreign",
      installation: "ins_b",
    });
    assert.deepStrictEqual(whose("ins_a", { config: null }), { kind: "unproven" });
    assert.deepStrictEqual(whose("ins_a", { config: "{}" }), { kind: "unproven" });
    assert.deepStrictEqual(whose("ins_a", { labels: ours, config: config("ins_b") }), {
      kind: "foreign",
      installation: "ins_b",
    });
  });
});
