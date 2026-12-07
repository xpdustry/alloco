/**
 * Node › Health's `gateway-ports` passes only on this installation's gateway: another
 * installation's, left on the host a restore replaced, is named with what to do, even while this
 * node's own gateway took its config. `gateway-overlay` degrades only on an overlay that is the
 * reason it is not served.
 */
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { Engine } from "#engine/Engine.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import { Label } from "#engine/Labels.ts";
import { CaddySync } from "#gateway/CaddySync.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import * as TestStore from "#store/TestStore.ts";

import { gatewayOverlay, gatewayPorts, NodeProbe, SECCOMP_GUARD_OK_LINE } from "./NodeProbe.ts";
import * as TestLifecycle from "./TestLifecycle.ts";

const portsCheck = Effect.gen(function* () {
  const probe = yield* NodeProbe;
  const report = yield* probe.runSystem;
  return Option.getOrUndefined(
    Arr.findFirst(report.checks, (check) => check.id === "gateway-ports"),
  );
});

layer(TestStore.platform, { buildPerTest: true })("gateway ports", (it) => {
  describe("Node Health", () => {
    it.effect("names another installation's gateway on 80 and 443, and never passes it", () =>
      TestLifecycle.world(
        () =>
          Effect.gen(function* () {
            const host = yield* FakeHostControl;
            const engine = yield* FakeEngineControl;
            const gateway = yield* CaddySync;
            yield* host.setProbe({ portsFree: { http: false, https: false } });
            const synced = yield* gateway.reconcileNow;
            assert.isNotNull(synced.appliedRevision, "this node's own gateway took its config");
            yield* engine.plantForeignContainer("alloco.ins_other.gateway", {
              [Label.installation]: "ins_other",
              [Label.kind]: "gateway",
            });
            const check = yield* portsCheck;
            assert.deepInclude(check, {
              status: "degraded",
              found:
                "80 and 443 in use, and installation ins_other's gateway runs here as alloco.ins_other.gateway",
              fix: "This gateway belongs to another installation. If it is no longer needed, remove it: docker rm -f alloco.ins_other.gateway",
            });
            const live = yield* (yield* Engine).listLiveMounters;
            assert.isTrue(
              live.some((found) => found.name === "alloco.ins_other.gateway"),
              "alloco removes nothing it does not own",
            );
          }),
        {
          probes: true,
          helpers: () => Effect.succeed({ exitCode: 0, logs: `${SECCOMP_GUARD_OK_LINE}\n` }),
        },
      ),
    );

    it("names the gateway answering with another installation's config", () => {
      assert.deepInclude(
        gatewayPorts({ portsFree: { http: false, https: false } }, false, [
          {
            seen: "installation ins_other's gateway answers on /run/x/admin.sock",
            container: null,
          },
        ]),
        {
          status: "degraded",
          found:
            "80 and 443 in use, and installation ins_other's gateway answers on /run/x/admin.sock",
        },
      );
    });
  });

  describe("gateway overlay", () => {
    it("degrades on an overlay it serves without, and only then", () => {
      const refused = gatewayOverlay({ state: "refused", detail: "it is not valid JSON" });
      assert.strictEqual(refused.status, "degraded");
      assert.include(refused.found, "gateway-overlay.json is not applied: it is not valid JSON");
      assert.include(refused.fix ?? "", "Fix or remove gateway-overlay.json");
      for (const state of ["none", "applied", "pending"] as const) {
        const check = gatewayOverlay({ state, detail: state === "applied" ? "1 handler" : null });
        assert.strictEqual(check.status, "pass", state);
        assert.strictEqual(check.id, "gateway-overlay");
      }
    });
  });
});
