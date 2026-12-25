import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { Endpoint } from "./Topology.ts";

export type Entry = Pick<
  Endpoint,
  "network" | "container" | "name" | "aliases" | "ipv4" | "ipv6" | "egress"
>;

export type Found =
  | { readonly _tag: "Container"; readonly entry: Entry }
  | { readonly _tag: "Alias"; readonly entry: Entry };

export interface View {
  readonly find: (name: string) => Found | undefined;
  readonly at: (address: string) => Entry | undefined;
}

interface Shape {
  /** When two containers share a name, the later entry answers. */
  readonly replace: (entries: ReadonlyArray<Entry>) => Effect.Effect<void>;
  readonly view: (network: string) => Effect.Effect<View>;
}

export class DnsRegistry extends Context.Service<DnsRegistry, Shape>()("alloco/net/DnsRegistry") {}

export const LOCAL_SUFFIX = ".internal";

export const canonicalName = (entry: Entry) => `${entry.name.toLowerCase()}${LOCAL_SUFFIX}`;

const viewOf = (entries: ReadonlyArray<Entry>): View => {
  const names = new Map<string, Found>();
  const addresses = new Map<string, Entry>();
  const put = (name: string, found: Found) => {
    const lower = name.toLowerCase();
    names.set(lower, found);
    names.set(`${lower}${LOCAL_SUFFIX}`, found);
  };
  for (const entry of entries) {
    for (const alias of entry.aliases) put(alias, { _tag: "Alias", entry });
  }
  for (const entry of entries) {
    put(entry.name, { _tag: "Container", entry });
    addresses.set(entry.ipv4, entry);
    if (entry.ipv6 !== null) addresses.set(entry.ipv6, entry);
  }
  return { find: (name) => names.get(name), at: (address) => addresses.get(address) };
};

const EMPTY = viewOf([]);

const make = Effect.sync(() => {
  let views: ReadonlyMap<string, View> = new Map();
  return DnsRegistry.of({
    replace: (entries) =>
      Effect.sync(() => {
        const groups = Object.entries(Arr.groupBy(entries, (entry) => entry.network));
        views = new Map(Arr.map(groups, ([network, group]) => [network, viewOf(group)]));
      }),
    view: (network) => Effect.sync(() => views.get(network) ?? EMPTY),
  });
});

export const layer = Layer.effect(DnsRegistry, make);
