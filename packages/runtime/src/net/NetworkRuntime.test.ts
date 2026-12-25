import * as Logger from "@alloco/core/observability/Logger.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as FakeHost from "#host/FakeHost.ts";

import * as DnsRegistry from "./DnsRegistry.ts";
import * as FakeKernel from "./FakeKernel.ts";
import * as Names from "./NetworkInterfaceNames.ts";
import * as NetworkRuntime from "./NetworkRuntime.ts";
import * as Topology from "./Topology.ts";

const INSTALLATION = "test";
const PID = 4242;
const RED = Names.bridgeOf(INSTALLATION, "red");
const A1 = Names.vethOf(INSTALLATION, "a1");

const runtime = NetworkRuntime.layer({ installation: INSTALLATION }).pipe(
  Layer.provideMerge(DnsRegistry.layer),
);
const host = Layer.mergeAll(FakeKernel.layer, FakeHost.layer, Logger.silent);
const fakes = Layer.provideMerge(runtime, host);

const red = { key: "red", ipv4: "10.42.1.0/24", ipv6: null };
const spec = (
  container: string,
  extra: Partial<Topology.EndpointSpec> = {},
): Topology.EndpointSpec => ({
  container,
  network: "red",
  name: container,
  egress: "internet",
  ...extra,
});
const game: Topology.Publication = {
  protocol: "udp",
  hostIp: "0.0.0.0",
  hostPort: 6567,
  containerPort: 6567,
};

const changesOf = Effect.fn("changesOf")(function* <A, E, R>(use: Effect.Effect<A, E, R>) {
  const { journal } = yield* FakeKernel.FakeKernelControl;
  const before = yield* journal;
  yield* use;
  const after = yield* journal;
  return Arr.drop(after, before.length);
});

const lookup = Effect.fn("lookup")(function* (name: string) {
  const registry = yield* DnsRegistry.DnsRegistry;
  const view = yield* registry.view("red");
  return view.find(name)?.entry.ipv4;
});

const state = Effect.gen(function* () {
  const network = yield* NetworkRuntime.NetworkRuntime;
  const kernel = yield* FakeKernel.FakeKernelControl;
  const topology = yield* network.topology;
  const links = yield* kernel.links;
  const namespaces = yield* kernel.namespaces;
  const served = yield* kernel.listeners;
  const listeners = Arr.map(served, ({ network: key, address }) => ({ key, address }));
  const enforced = yield* kernel.enforced;
  const a1 = yield* lookup("a1");
  const a2 = yield* lookup("a2");
  return { topology, links, namespaces, listeners, enforced, a1, a2 };
});

describe("attaching", () => {
  it.effect("raises the host's end only once the firewall knows the container", () =>
    Effect.gen(function* () {
      const network = yield* NetworkRuntime.NetworkRuntime;
      yield* network.ensureNetwork(red);
      const changes = yield* changesOf(network.attachPid(PID, spec("a1")));
      assert.deepStrictEqual(changes, [`connect ${A1}`, "enforce", `raise ${A1}`]);
      const { a1 } = yield* state;
      assert.strictEqual(a1, "10.42.1.2");
    }).pipe(Effect.provide(fakes)),
  );

  it.effect("leaves nothing behind when the host refuses", () =>
    Effect.gen(function* () {
      const network = yield* NetworkRuntime.NetworkRuntime;
      const kernel = yield* FakeKernel.FakeKernelControl;
      yield* network.ensureNetwork(red);
      const before = yield* state;
      for (const step of ["connect", "enforce", "raise"] as const) {
        yield* kernel.failNext(step);
        const error = yield* Effect.flip(network.attachPid(PID, spec("a1")));
        assert.strictEqual(error._tag, "NetworkCommandFailed");
        const after = yield* state;
        assert.deepStrictEqual(after, before);
      }
    }).pipe(Effect.provide(fakes)),
  );

  it.effect("cleans up after the first of two attaches of one container at the same time", () =>
    Effect.gen(function* () {
      const network = yield* NetworkRuntime.NetworkRuntime;
      yield* network.ensureNetwork(red);
      const changes = yield* changesOf(
        Effect.all(
          [network.attachNamed("one", spec("a1")), network.attachNamed("two", spec("a1"))],
          { concurrency: "unbounded" },
        ),
      );
      assert.deepStrictEqual(changes, [
        `connect ${A1}`,
        "enforce",
        `raise ${A1}`,
        "enforce",
        `removeLink ${A1}`,
        "removeNamespace one",
        "forgetAddress 10.42.1.2",
        `connect ${A1}`,
        "enforce",
        `raise ${A1}`,
      ]);
      const { namespaces } = yield* state;
      assert.deepStrictEqual(namespaces, new Set(["two"]));
    }).pipe(Effect.provide(fakes)),
  );

  it.effect("refuses a port that a process on the host listens on", () =>
    Effect.gen(function* () {
      const network = yield* NetworkRuntime.NetworkRuntime;
      const control = yield* FakeHost.FakeHostControl;
      yield* network.ensureNetwork(red);
      yield* control.holdPort("udp", 6567, true);
      const error = yield* Effect.flip(network.attachPid(PID, spec("a1", { ports: [game] })));
      assert.strictEqual(
        error.message,
        "Host port 6567/udp is used by a process on the host. Choose another port.",
      );
    }).pipe(Effect.provide(fakes)),
  );

  it.effect("detaches a container whose namespace is already gone, and its named one", () =>
    Effect.gen(function* () {
      const network = yield* NetworkRuntime.NetworkRuntime;
      const kernel = yield* FakeKernel.FakeKernelControl;
      yield* network.ensureNetwork(red);
      yield* network.attachNamed("job", spec("a1"));
      yield* kernel.endContainer("a1");
      const changes = yield* changesOf(network.detach("a1"));
      assert.deepStrictEqual(changes, [
        "enforce",
        "removeNamespace job",
        "forgetAddress 10.42.1.2",
      ]);
      const again = yield* changesOf(network.detach("a1"));
      assert.deepStrictEqual(again, []);
    }).pipe(Effect.provide(fakes)),
  );
});

it.effect("moves a port with one ruleset, then ends the old container's flows", () =>
  Effect.gen(function* () {
    const network = yield* NetworkRuntime.NetworkRuntime;
    yield* network.ensureNetwork(red);
    yield* network.attachPid(PID, spec("a1", { ports: [game] }));
    yield* network.attachPid(PID + 1, spec("a2"));
    const changes = yield* changesOf(network.publish("a2", [game], { replaces: "a1" }));
    assert.deepStrictEqual(changes, ["enforce", "forgetPublication 10.42.1.2 udp/6567"]);
    const again = yield* changesOf(network.publish("a2", [game]));
    assert.deepStrictEqual(again, ["enforce"]);
  }).pipe(Effect.provide(fakes)),
);

it.effect("prunes containers the caller no longer has", () =>
  Effect.gen(function* () {
    const network = yield* NetworkRuntime.NetworkRuntime;
    yield* network.ensureNetwork(red);
    yield* network.attachPid(PID, spec("a1"));
    yield* network.attachPid(PID + 1, spec("a2"));
    yield* network.prune(new Set(["a2"]));
    const { endpoints } = yield* network.topology;
    assert.deepStrictEqual(
      Arr.map(endpoints, ({ container }) => container),
      ["a2"],
    );
  }).pipe(Effect.provide(fakes)),
);

it.effect("puts back a firewall that something else removed", () =>
  Effect.gen(function* () {
    const network = yield* NetworkRuntime.NetworkRuntime;
    const kernel = yield* FakeKernel.FakeKernelControl;
    yield* network.ensureNetwork(red);
    const repaired = yield* network.repair;
    assert.isFalse(repaired);
    yield* kernel.flush;
    yield* TestClock.adjust(Duration.seconds(6));
    const { enforced, topology } = yield* state;
    const { networks, endpoints } = topology;
    assert.deepStrictEqual(enforced, { networks, endpoints });
  }).pipe(Effect.provide(fakes)),
);

it.effect("continues after a restart with the containers still running", () =>
  Effect.gen(function* () {
    const kernel = yield* FakeKernel.FakeKernelControl;
    yield* Effect.gen(function* () {
      const network = yield* NetworkRuntime.NetworkRuntime;
      yield* network.ensureNetwork(red);
      yield* network.attachPid(PID, spec("a1"));
      yield* network.attachPid(PID + 1, spec("a2"));
    }).pipe(Effect.provide(runtime));
    yield* kernel.endContainer("a2");
    yield* kernel.addLink("av-000000000000");
    const { topology, links, a1, a2 } = yield* state.pipe(Effect.provide(runtime));
    assert.deepStrictEqual(
      Arr.map(topology.endpoints, ({ container }) => container),
      ["a1"],
    );
    assert.deepStrictEqual(links, new Set([RED, A1]));
    assert.strictEqual(a1, "10.42.1.2");
    assert.isUndefined(a2);
  }).pipe(Effect.provide(host)),
);

it.effect("starts although a container ends meanwhile", () =>
  Effect.gen(function* () {
    const kernel = yield* FakeKernel.FakeKernelControl;
    yield* Effect.gen(function* () {
      const network = yield* NetworkRuntime.NetworkRuntime;
      yield* network.ensureNetwork(red);
      yield* network.attachPid(PID, spec("a1"));
    }).pipe(Effect.provide(runtime));
    yield* kernel.endOnRaise("a1");
    const { links } = yield* state.pipe(Effect.provide(runtime));
    assert.deepStrictEqual(links, new Set([RED]));
  }).pipe(Effect.provide(host)),
);

const moved = { ...red, ipv4: "10.42.9.0/24" };

describe("a network change the host refuses", () => {
  it.effect("gives back the previous subnet, with its bridge and DNS server", () =>
    Effect.gen(function* () {
      const network = yield* NetworkRuntime.NetworkRuntime;
      const kernel = yield* FakeKernel.FakeKernelControl;
      yield* network.ensureNetwork(red);
      const before = yield* state;
      for (const step of ["closeBridge", "enforce", "openBridge", "raise", "serve"] as const) {
        yield* kernel.failNext(step);
        const changes = yield* changesOf(
          Effect.map(Effect.flip(network.ensureNetwork(moved)), ({ _tag }) =>
            assert.notStrictEqual(_tag, "RollbackFailed"),
          ),
        );
        assert.deepStrictEqual(Arr.takeRight(changes, 3), [
          `closeBridge ${RED}`,
          `openBridge ${RED} 10.42.1.0/24`,
          `raise ${RED}`,
        ]);
        const after = yield* state;
        assert.deepStrictEqual(after, before);
      }
    }).pipe(Effect.provide(fakes)),
  );

  it.effect("keeps a network it could not remove", () =>
    Effect.gen(function* () {
      const network = yield* NetworkRuntime.NetworkRuntime;
      const kernel = yield* FakeKernel.FakeKernelControl;
      yield* network.ensureNetwork(red);
      const before = yield* state;
      for (const step of ["closeBridge", "enforce"] as const) {
        yield* kernel.failNext(step);
        const changes = yield* changesOf(Effect.flip(network.removeNetwork("red")));
        assert.deepStrictEqual(Arr.takeRight(changes, 2), [
          `openBridge ${RED} 10.42.1.0/24`,
          `raise ${RED}`,
        ]);
        const after = yield* state;
        assert.deepStrictEqual(after, before);
      }
    }).pipe(Effect.provide(fakes)),
  );

  it.effect("says so when the previous state cannot be restored either", () =>
    Effect.gen(function* () {
      const network = yield* NetworkRuntime.NetworkRuntime;
      const kernel = yield* FakeKernel.FakeKernelControl;
      yield* network.ensureNetwork(red);
      yield* kernel.failNext("enforce");
      yield* kernel.failNext("openBridge");
      const error = yield* Effect.flip(network.removeNetwork("red"));
      assert.strictEqual(error._tag, "RollbackFailed");
      assert.include(error.message, "enforce  exited 1");
      assert.include(error.message, `openBridge ${RED} 10.42.1.0/24 exited 1`);
      const before = yield* network.topology;
      assert.strictEqual(before.networks.length, 1);
      yield* network.ensureNetwork(red);
      const { links, listeners } = yield* state;
      assert.deepStrictEqual(links, new Set([RED]));
      assert.deepStrictEqual(listeners, [{ key: "red", address: "10.42.1.1" }]);
    }).pipe(Effect.provide(fakes)),
  );
});

describe("a removal that does not finish", () => {
  it.effect("ends after a restart, wherever alloco was killed", () =>
    Effect.gen(function* () {
      const kernel = yield* FakeKernel.FakeKernelControl;
      for (const step of ["enforce", "removeLinks", "removeNamespace", "forgetAddress"] as const) {
        yield* Effect.gen(function* () {
          const network = yield* NetworkRuntime.NetworkRuntime;
          yield* network.ensureNetwork(red);
          yield* network.attachNamed("job", spec("a1"));
          yield* kernel.crashOn(step);
          const exit = yield* Effect.exit(network.detach("a1"));
          assert.isTrue(Exit.hasDies(exit), step);
        }).pipe(Effect.provide(runtime));
        const changes = yield* changesOf(
          Effect.gen(function* () {
            const { topology, links, namespaces } = yield* state;
            assert.deepStrictEqual(topology.endpoints, [], step);
            assert.deepStrictEqual(topology.removals, [], step);
            assert.deepStrictEqual(links, new Set([RED]), step);
            assert.deepStrictEqual(namespaces, new Set(), step);
          }).pipe(Effect.provide(runtime)),
        );
        assert.isAbove(
          changes.indexOf("forgetAddress 10.42.1.2"),
          changes.indexOf("enforce"),
          step,
        );
      }
    }).pipe(Effect.provide(host)),
  );

  it.effect("is tried again by the next repair, and its address waits for it", () =>
    Effect.gen(function* () {
      const network = yield* NetworkRuntime.NetworkRuntime;
      const kernel = yield* FakeKernel.FakeKernelControl;
      yield* network.ensureNetwork(red);
      yield* network.attachNamed("job", spec("a1"));
      yield* kernel.failNext("removeNamespace");
      const error = yield* Effect.flip(network.detach("a1"));
      assert.strictEqual(error._tag, "NetworkCommandFailed");
      const a2 = yield* network.attachPid(PID, spec("a2"));
      assert.strictEqual(a2.ipv4, "10.42.1.3");
      yield* TestClock.adjust(Duration.seconds(6));
      const { topology, namespaces } = yield* state;
      assert.deepStrictEqual(topology.removals, []);
      assert.deepStrictEqual(namespaces, new Set());
      const a3 = yield* network.attachPid(PID + 1, spec("a3"));
      assert.strictEqual(a3.ipv4, "10.42.1.2");
    }).pipe(Effect.provide(fakes)),
  );

  it.effect("ends before another container takes over the namespace's name", () =>
    Effect.gen(function* () {
      const network = yield* NetworkRuntime.NetworkRuntime;
      const kernel = yield* FakeKernel.FakeKernelControl;
      yield* network.ensureNetwork(red);
      yield* network.attachNamed("job", spec("a1"));
      yield* kernel.failNext("removeNamespace");
      yield* Effect.flip(network.detach("a1"));
      yield* network.attachNamed("job", spec("a2"));
      yield* TestClock.adjust(Duration.seconds(6));
      const { namespaces } = yield* state;
      assert.deepStrictEqual(namespaces, new Set(["job"]));
    }).pipe(Effect.provide(fakes)),
  );

  it.effect("is kept for later when an attach fails and cannot be cleaned up", () =>
    Effect.gen(function* () {
      const network = yield* NetworkRuntime.NetworkRuntime;
      const kernel = yield* FakeKernel.FakeKernelControl;
      yield* network.ensureNetwork(red);
      yield* kernel.failNext("raise");
      yield* kernel.failNext("removeNamespace");
      const error = yield* Effect.flip(network.attachNamed("job", spec("a1")));
      assert.strictEqual(error._tag, "RollbackFailed");
      yield* TestClock.adjust(Duration.seconds(6));
      const { topology, namespaces } = yield* state;
      assert.deepStrictEqual(topology.removals, []);
      assert.deepStrictEqual(namespaces, new Set());
    }).pipe(Effect.provide(fakes)),
  );

  it.effect("keeps removal pending when rollback ruleset enforcement fails", () =>
    Effect.gen(function* () {
      const network = yield* NetworkRuntime.NetworkRuntime;
      const kernel = yield* FakeKernel.FakeKernelControl;
      yield* network.ensureNetwork(red);
      yield* kernel.failNext("raise");
      yield* kernel.failNext("enforce", 2);
      const error = yield* Effect.flip(network.attachNamed("job", spec("a1")));
      assert.strictEqual(error._tag, "RollbackFailed");
      const beforeRepair = yield* state;
      assert.strictEqual(beforeRepair.topology.removals.length, 1);
      yield* TestClock.adjust(Duration.seconds(6));
      const afterRepair = yield* state;
      assert.deepStrictEqual(afterRepair.topology.removals, []);
      assert.deepStrictEqual(afterRepair.namespaces, new Set());
    }).pipe(Effect.provide(fakes)),
  );
});
