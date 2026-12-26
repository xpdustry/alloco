/**
 * Node › Health's `gateway-ports` passes only on this installation's gateway: another
 * installation's, left on the host a restore replaced, is named with what to do, even while this
 * node's own gateway took its config. `gateway-overlay` degrades only on an overlay that is the
 * reason it is not served.
 */
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { CaddySync } from "#domains/CaddySync.ts";
import { DEFAULT } from "#domains/GatewayPorts.ts";
import * as TestStore from "#store/TestStore.ts";
import { gatewayOverlay, gatewayPorts } from "#system/GatewayChecks.ts";
import { NodeProbe } from "#system/NodeProbe.ts";
import { SECCOMP_GUARD_OK_LINE } from "#system/SeccompGuard.ts";
import { stepsOf } from "#system/TestHealth.ts";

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
            const foreign = yield* engine.plantForeignContainer("alloco.ins_other.gateway", {
              [Label.installation]: "ins_other",
              [Label.kind]: "gateway",
            });
            const check = yield* portsCheck;
            assert.deepInclude(check, {
              status: "degraded",
              found:
                "80 and 443 in use, and installation ins_other's gateway runs here as alloco.ins_other.gateway",
              fix: [
                {
                  text: `It belongs to another installation. If nobody needs it, stop it with that installation's own command, or remove container ${foreign} from containerd.`,
                },
              ],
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

    it.effect("ignores another installation's gateway on other ports", () =>
      TestLifecycle.world(
        () =>
          Effect.gen(function* () {
            const engine = yield* FakeEngineControl;
            const gateway = yield* CaddySync;
            yield* gateway.reconcileNow;
            const plant = (name: string, ports: string) =>
              engine.plantForeignContainer(name, {
                [Label.installation]: "ins_other",
                [Label.kind]: "gateway",
                [Label.gatewayPorts]: ports,
              });
            yield* plant("alloco.ins_other.gateway", "8080/8443");
            const disjoint = yield* portsCheck;
            assert.strictEqual(disjoint?.status, "pass");
            yield* plant("alloco.ins_third.gateway", "8081/443");
            const shared = yield* portsCheck;
            assert.strictEqual(shared?.status, "degraded");
            assert.include(shared?.found ?? "", "runs here as alloco.ins_third.gateway");
            assert.notInclude(stepsOf(shared), "alloco.ins_other.gateway");
          }),
        {
          probes: true,
          helpers: () => Effect.succeed({ exitCode: 0, logs: `${SECCOMP_GUARD_OK_LINE}\n` }),
        },
      ),
    );

    it("names the gateway answering with another installation's config", () => {
      assert.deepInclude(
        gatewayPorts({ portsFree: { http: false, https: false } }, DEFAULT, false, [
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
      assert.include(stepsOf(refused), "Fix or remove gateway-overlay.json");
      for (const state of ["none", "applied", "pending"] as const) {
        const check = gatewayOverlay({ state, detail: state === "applied" ? "1 handler" : null });
        assert.strictEqual(check.status, "pass", state);
        assert.strictEqual(check.id, "gateway-overlay");
      }
    });
  });
});
