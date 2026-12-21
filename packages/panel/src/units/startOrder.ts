import type { Schemas } from "../api/client.ts";
import type { ProjectUnits } from "../projects/orgUnits.ts";
import type { SharedServer } from "../shares/shares.ts";

type Unit = Schemas["Unit"];

export interface OrderedServer {
  readonly id: string;
  readonly name: string;
  readonly project: string;
  readonly startsAfter: ReadonlyArray<string>;
}

type Waiter = Pick<OrderedServer, "id" | "startsAfter">;

export const waitingOn = (servers: ReadonlyArray<Waiter>, unit: string): Set<string> => {
  const waiters = new Map<string, Array<string>>();
  for (const server of servers) {
    for (const after of server.startsAfter) {
      waiters.set(after, [...(waiters.get(after) ?? []), server.id]);
    }
  }
  const found = new Set<string>();
  const queue = [unit];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const waiter of waiters.get(next) ?? []) {
      if (waiter === unit || found.has(waiter)) continue;
      found.add(waiter);
      queue.push(waiter);
    }
  }
  return found;
};

export const startsBefore = (
  servers: ReadonlyArray<OrderedServer>,
  unit: string,
): ReadonlyArray<OrderedServer> => servers.filter((server) => server.startsAfter.includes(unit));

export const outsideOrder = (
  servers: ReadonlyArray<OrderedServer>,
  unit: { readonly id: string; readonly startsAfter: ReadonlyArray<string> },
): ReadonlyArray<string> => {
  const listed = new Set(servers.map((server) => server.id));
  return unit.startsAfter.filter((id) => id !== unit.id && !listed.has(id));
};

export const outsideLabel = (id: string, name: string | undefined) =>
  name ?? `Shared or unavailable server (${id})`;

/** A server the picker offers. */
export interface PickServer {
  readonly id: string;
  readonly name: string;
  /** What it runs, for its icon: unknown for another organisation's. */
  readonly unit: Unit | null;
  /** The organisation it is shared by. */
  readonly from: string | null;
  /** Why it cannot be picked. */
  readonly blocked: string | null;
}

/** A project and its servers, or, without a project, the servers of other organisations. */
export interface PickGroup {
  readonly id: string;
  readonly name: string;
  readonly project: Schemas["Project"] | null;
  readonly servers: ReadonlyArray<PickServer>;
}

/**
 * What a server may wait for, by project. `unit` is the one being edited: it is left out, and those
 * that wait for it already are blocked. Servers held in `keep` but on no list stay, to be unpicked.
 */
export const pickGroups = ({
  rows,
  unit = null,
  shared,
  keep = [],
  names = new Map(),
}: {
  readonly rows: ReadonlyArray<ProjectUnits>;
  readonly unit?: Pick<Unit, "id" | "name"> | null;
  readonly shared: ReadonlyArray<SharedServer>;
  readonly keep?: ReadonlyArray<string>;
  readonly names?: ReadonlyMap<string, string>;
}): ReadonlyArray<PickGroup> => {
  const units = rows.flatMap((row) => row.units ?? []);
  const waiting = unit === null ? new Set<string>() : waitingOn(units, unit.id);
  const projects = rows.map(({ project, units: own = [] }) => ({
    id: project.id,
    name: project.name,
    project,
    servers: own
      .filter((each) => each.id !== unit?.id)
      .map((each) => ({
        id: each.id,
        name: each.name,
        unit: each,
        from: null,
        blocked: waiting.has(each.id) ? `Already waits for ${unit?.name}` : null,
      })),
  }));
  const listed = new Set([...units.map((each) => each.id), unit?.id]);
  const others = new Map(
    [
      ...keep.map((id) => ({ id, name: outsideLabel(id, names.get(id)), from: null })),
      ...shared,
    ].map((each) => [each.id, { ...each, unit: null, blocked: null }] as const),
  );
  const outside = {
    id: "shared",
    name: "Shared with this organisation",
    project: null,
    servers: [...others.values()].filter((each) => !listed.has(each.id)),
  };
  return [...projects, outside].filter((group) => group.servers.length > 0);
};

/** The groups a search leaves: all of a project named in it, else its servers that are. */
export const foundIn = (
  groups: ReadonlyArray<PickGroup>,
  search: string,
): ReadonlyArray<PickGroup> => {
  const words = search.toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return groups;
  return groups.flatMap((group) => {
    const servers = group.servers.filter((server) => {
      const text = `${group.name} ${server.from ?? ""} ${server.name}`.toLowerCase();
      return words.every((word) => text.includes(word));
    });
    return servers.length === 0 ? [] : [{ ...group, servers }];
  });
};

/** The servers of a group its checkbox acts on: a blocked one can only be unpicked. */
const pickable = (group: PickGroup, selected: ReadonlyArray<string>) =>
  group.servers.filter((server) => server.blocked === null || selected.includes(server.id));

/** How much of a group is picked: `all` is every server that may be. */
export const pickedOf = (group: PickGroup, selected: ReadonlyArray<string>) => {
  const free = pickable(group, selected);
  const count = group.servers.filter((server) => selected.includes(server.id)).length;
  const all = free.length > 0 && count === free.length;
  return { count, all, some: count > 0 && !all, none: free.length === 0 };
};

/** Picks every server of a group that may be, or clears them once all are. */
export const toggledGroup = (
  selected: ReadonlyArray<string>,
  group: PickGroup,
): ReadonlyArray<string> => {
  const ids = pickable(group, selected).map((server) => server.id);
  const rest = selected.filter((id) => !ids.includes(id));
  return pickedOf(group, selected).all ? rest : [...rest, ...ids];
};

export const toggled = (selected: ReadonlyArray<string>, id: string): ReadonlyArray<string> =>
  selected.includes(id) ? selected.filter((each) => each !== id) : [...selected, id];

export const sameOrder = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((id) => b.includes(id));
