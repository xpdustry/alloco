import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { DnsServer } from "./DnsServer.ts";
import { Kernel } from "./Kernel.ts";
import { NetworkFailed } from "./NetworkErrors.ts";
import { PortRelay } from "./PortRelay.ts";
import * as Topology from "./Topology.ts";

type Step = "enforce" | "removeLinks" | "openBridge" | "connect" | "raise" | "forgetAddress";

export class FakeKernelControl extends Context.Service<
  FakeKernelControl,
  {
    /** Every change since the last call, oldest first. */
    readonly changes: Effect.Effect<ReadonlyArray<string>>;
    readonly links: Set<string>;
    readonly failNext: (step: Step) => Effect.Effect<void>;
    /** Forgets the rules, as `nft flush ruleset` does. */
    readonly flush: Effect.Effect<void>;
  }
>()("alloco/net/FakeKernelControl") {}

const make = Effect.sync(() => {
  const links = new Set<string>();
  const failing = new Set<Step>();
  let journal: Array<string> = [];
  let saved = Topology.empty;
  let enforced: Topology.Topology | undefined;
  let forwarding = false;

  const change = (step: Step, detail: string, apply: () => void) =>
    Effect.suspend(() => {
      if (failing.delete(step)) return NetworkFailed.make({ step, detail: "injected" });
      apply();
      journal.push(`${step} ${detail}`.trim());
      return Effect.void;
    });

  const kernel = Kernel.of({
    load: Effect.sync(() => saved),
    save: (topology) =>
      Effect.sync(() => {
        saved = topology;
      }),
    startForwarding: Effect.sync(() => {
      const before = forwarding;
      forwarding = true;
      return before;
    }),
    links: Effect.sync(() => new Set(links)),
    removeLinks: (names) =>
      change("removeLinks", names.join(" "), () => {
        for (const name of names) links.delete(name);
      }),
    openBridge: ({ bridge }) =>
      Effect.as(
        change("openBridge", bridge, () => links.add(bridge)),
        `/run/alloco-fake/${bridge}/resolv.conf`,
      ),
    connect: ({ veth }) => change("connect", veth, () => links.add(veth)),
    raise: (link) => change("raise", link, () => undefined),
    enforce: (topology) =>
      change("enforce", "", () => {
        enforced = topology;
      }),
    intact: (topology) => Effect.sync(() => enforced === topology),
    forwardingRefused: Effect.succeed([]),
    forgetAddress: (address) =>
      Effect.as(
        change("forgetAddress", address, () => undefined),
        undefined,
      ),
  });

  const control = FakeKernelControl.of({
    changes: Effect.sync(() => {
      const made = journal;
      journal = [];
      return made;
    }),
    links,
    failNext: (step) => Effect.sync(() => void failing.add(step)),
    flush: Effect.sync(() => {
      enforced = undefined;
    }),
  });

  return Context.make(Kernel, kernel).pipe(
    Context.add(DnsServer, DnsServer.of({ settle: () => Effect.succeed(new Map()) })),
    Context.add(PortRelay, PortRelay.of({ settle: () => Effect.succeed(new Map()) })),
    Context.add(FakeKernelControl, control),
  );
});

export const layer = Layer.effectContext(make);
