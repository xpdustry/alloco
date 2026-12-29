import * as Logger from "@alloco/core/observability/Logger.ts";
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as FakeHost from "#host/FakeHost.ts";

import * as FakeKernel from "./FakeKernel.ts";
import * as Names from "./NetworkInterfaceNames.ts";
import * as NetworkRuntime from "./NetworkRuntime.ts";
import type * as Topology from "./Topology.ts";

const INSTALLATION = "test";
const PID = 4242;
const BRIDGE = Names.bridgeOf(INSTALLATION, "red");
const A1 = Names.vethOf(INSTALLATION, "a1");
const RED = { key: "red", ipv4: "10.42.1.0/24", ipv6: null };

const runtime = NetworkRuntime.layerWithRelay({ installation: INSTALLATION });
const host = Layer.mergeAll(FakeKernel.layer, FakeHost.layer, Logger.silent);
const fakes = Layer.provideMerge(runtime, host);

const spec = (container: string, ports: ReadonlyArray<Topology.Publication> = []) => ({
  container,
  network: "red",
  name: container,
  ports,
});

const containers = Effect.gen(function* () {
  const network = yield* NetworkRuntime.NetworkRuntime;
  const { endpoints } = yield* network.topology;
  return Arr.map(endpoints, ({ container }) => container);
});

const attached = [`connect ${A1}`, "enforce", `raise ${A1}`];
const detached = ["enforce", `removeLinks ${A1}`, "forgetAddress 10.42.1.2"];

it.effect(
  "raises a container's link after the firewall knows it, and frees it before the next",
  () =>
    Effect.gen(function* () {
      const network = yield* NetworkRuntime.NetworkRuntime;
      const kernel = yield* FakeKernel.FakeKernelControl;
      yield* network.ensureNetwork(RED);
      yield* kernel.changes;
      yield* Effect.all([network.attachPid(PID, spec("a1")), network.attachPid(PID, spec("a1"))], {
        concurrency: "unbounded",
      });
      const changes = yield* kernel.changes;
      assert.deepStrictEqual(changes, [...attached, ...detached, ...attached]);
    }).pipe(Effect.provide(fakes)),
);

it.effect("leaves nothing behind when the host refuses a step", () =>
  Effect.gen(function* () {
    const network = yield* NetworkRuntime.NetworkRuntime;
    const kernel = yield* FakeKernel.FakeKernelControl;
    yield* kernel.failNext("openBridge");
    yield* Effect.flip(network.ensureNetwork(RED));
    const { networks } = yield* network.topology;
    assert.deepStrictEqual(networks, []);
    yield* network.ensureNetwork(RED);
    for (const step of ["connect", "raise"] as const) {
      yield* kernel.failNext(step);
      const { message } = yield* Effect.flip(network.attachPid(PID, spec("a1")));
      assert.strictEqual(message, `${step} failed: injected`);
      const left = yield* containers;
      assert.deepStrictEqual(left, []);
      assert.deepStrictEqual(kernel.links, new Set([BRIDGE]));
    }
  }).pipe(Effect.provide(fakes)),
);

it.effect("closes a network it could not move to another subnet, free to be opened again", () =>
  Effect.gen(function* () {
    const network = yield* NetworkRuntime.NetworkRuntime;
    const kernel = yield* FakeKernel.FakeKernelControl;
    const moved = { ...RED, ipv4: "10.42.9.0/24" };
    for (const step of ["enforce", "openBridge"] as const) {
      yield* network.ensureNetwork(RED);
      yield* kernel.failNext(step);
      yield* Effect.flip(network.ensureNetwork(moved));
      const { networks } = yield* network.topology;
      assert.deepStrictEqual(networks, []);
      assert.deepStrictEqual(kernel.links, new Set());
    }
    yield* network.ensureNetwork(moved);
    const { networks } = yield* network.topology;
    assert.strictEqual(networks[0]?.subnet.ipv4, "10.42.9.0/24");
  }).pipe(Effect.provide(fakes)),
);

it.effect("keeps a container it could not detach, until a restart finds its link gone", () =>
  Effect.gen(function* () {
    const kernel = yield* FakeKernel.FakeKernelControl;
    yield* Effect.gen(function* () {
      const network = yield* NetworkRuntime.NetworkRuntime;
      yield* network.ensureNetwork(RED);
      yield* network.attachPid(PID, spec("a1"));
      yield* kernel.failNext("forgetAddress");
      yield* Effect.flip(network.detach("a1"));
      const { ipv4 } = yield* network.attachPid(PID, spec("a2"));
      assert.strictEqual(ipv4, "10.42.1.3", "a1 still has its address");
    }).pipe(Effect.provide(runtime));
    kernel.links.add("av-000000000000");
    yield* kernel.changes;
    const left = yield* containers.pipe(Effect.provide(runtime));
    assert.deepStrictEqual(left, ["a2"]);
    const changes = yield* kernel.changes;
    assert.deepStrictEqual(changes, [
      "enforce",
      "removeLinks av-000000000000",
      "forgetAddress 10.42.1.2",
      `openBridge ${BRIDGE}`,
    ]);
  }).pipe(Effect.provide(host)),
);

it.effect("finishes in its next check what a failure left of a container", () =>
  Effect.gen(function* () {
    const network = yield* NetworkRuntime.NetworkRuntime;
    const kernel = yield* FakeKernel.FakeKernelControl;
    yield* network.ensureNetwork(RED);
    for (const step of ["enforce", "forgetAddress"] as const) {
      yield* network.attachPid(PID, spec("a1"));
      yield* kernel.failNext(step);
      yield* Effect.flip(network.detach("a1"));
      const left = yield* containers;
      assert.deepStrictEqual(left, ["a1"]);
      yield* TestClock.adjust(Duration.seconds(6));
      const after = yield* containers;
      assert.deepStrictEqual(after, []);
    }
    yield* kernel.failNext("raise");
    yield* kernel.failNext("forgetAddress");
    yield* Effect.flip(network.attachPid(PID, spec("a1")));
    const half = yield* containers;
    assert.deepStrictEqual(half, ["a1"], "an attach that could not be undone either");
    yield* TestClock.adjust(Duration.seconds(6));
    yield* network.removeNetwork("red");
  }).pipe(Effect.provide(fakes)),
);

it.effect("refuses a port that a process on the host listens on", () =>
  Effect.gen(function* () {
    const network = yield* NetworkRuntime.NetworkRuntime;
    const control = yield* FakeHost.FakeHostControl;
    yield* network.ensureNetwork(RED);
    yield* control.holdPort("udp", 6567, true);
    const game = {
      protocol: "udp",
      hostIp: "0.0.0.0",
      hostPort: 6567,
      containerPort: 6567,
    } as const;
    const { message } = yield* Effect.flip(network.attachPid(PID, spec("a1", [game])));
    assert.include(message, "Host port 6567/udp is used by a process on the host.");
  }).pipe(Effect.provide(fakes)),
);

it.effect("puts back a firewall that something else removed", () =>
  Effect.gen(function* () {
    const network = yield* NetworkRuntime.NetworkRuntime;
    const kernel = yield* FakeKernel.FakeKernelControl;
    yield* network.ensureNetwork(RED);
    const repaired = yield* network.repair;
    assert.isFalse(repaired);
    yield* kernel.flush;
    yield* kernel.changes;
    yield* TestClock.adjust(Duration.seconds(6));
    const changes = yield* kernel.changes;
    assert.deepStrictEqual(changes, ["enforce"]);
  }).pipe(Effect.provide(fakes)),
);
