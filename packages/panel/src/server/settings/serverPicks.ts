import { type Access, Catalog, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";

const waitingOn = (
  units: ReadonlyArray<Pick<Catalog.FleetUnit, "id" | "startsAfter">>,
  unitId: string,
): ReadonlySet<string> => {
  const found = new Set<string>();
  const queue = [unitId];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const { id, startsAfter } of units) {
      if (id === unitId || found.has(id) || !startsAfter.some((each) => each === next)) continue;
      found.add(id);
      queue.push(id);
    }
  }
  return found;
};

const PickServer = Schema.Struct({
  id: Ids.UnitId,
  name: Schema.String,
  /** What it runs, for its icon. Unknown for another organisation's server. */
  unit: Schema.NullOr(Schema.toType(Catalog.FleetUnit)),
  /** The organisation that shares it. */
  from: Schema.NullOr(Schema.String),
  /** Why it cannot be picked. */
  blocked: Schema.NullOr(Schema.String),
});
type PickServer = typeof PickServer.Type;

/** A project and its servers, or without a project, the servers of other organisations. */
export const PickGroup = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  project: Schema.NullOr(Schema.toType(Catalog.Project)),
  servers: Schema.Array(PickServer),
});
export type PickGroup = typeof PickGroup.Type;

export const ProjectServers = Schema.Struct({
  project: Schema.toType(Catalog.Project),
  units: Schema.Array(Schema.toType(Catalog.FleetUnit)),
});
type ProjectServers = typeof ProjectServers.Type;

export const SharedServer = Schema.Struct({
  id: Ids.UnitId,
  name: Schema.String,
  from: Schema.String,
});
type SharedServer = typeof SharedServer.Type;

const unitIdOf = Schema.decodeUnknownOption(Ids.UnitId);

export const sharedServers = (shares: ReadonlyArray<Access.Share>): ReadonlyArray<SharedServer> =>
  shares.flatMap(({ revokedAt, scope, name, sourceOrganisationName }) => {
    const id = unitIdOf(scope.slice("unit:".length));
    return revokedAt === null && id._tag === "Some"
      ? [{ id: id.value, name, from: sourceOrganisationName }]
      : [];
  });

/** What a server may wait for. The one being edited is left out, and those that wait for it are blocked. */
export const pickGroups = (options: {
  readonly projects: ReadonlyArray<ProjectServers>;
  readonly shared: ReadonlyArray<SharedServer>;
  readonly unit?: Pick<Catalog.Unit, "id" | "name">;
  /** Stay listed to be unpicked, even when no list holds them. */
  readonly keep: ReadonlyArray<Ids.UnitId>;
}): ReadonlyArray<PickGroup> => {
  const { projects, shared, unit, keep } = options;
  const units = projects.flatMap((each) => each.units);
  const waiting = unit === undefined ? new Set<string>() : waitingOn(units, unit.id);
  const own = projects.map(({ project, units: held }): PickGroup => ({
    id: project.id,
    name: project.name,
    project,
    servers: held
      .filter(({ id }) => id !== unit?.id)
      .map((each) => ({
        id: each.id,
        name: each.name,
        unit: each,
        from: null,
        blocked: waiting.has(each.id) ? `Already waits for ${unit?.name}` : null,
      })),
  }));
  const listed = new Set<string>([
    ...units.map(({ id }) => id),
    ...(unit === undefined ? [] : [unit.id]),
  ]);
  const outside = new Map(
    [
      ...keep.map((id) => ({ id, name: `Shared or unavailable server (${id})`, from: null })),
      ...shared,
    ].map((each): readonly [string, PickServer] => [
      each.id,
      { ...each, unit: null, blocked: null },
    ]),
  );
  const others: PickGroup = {
    id: "shared",
    name: "Shared with this organisation",
    project: null,
    servers: [...outside.values()].filter(({ id }) => !listed.has(id)),
  };
  return [...own, others].filter(({ servers }) => servers.length > 0);
};

/** The groups a search leaves: a whole project named in it, or else the servers that match. */
export const foundIn = (
  groups: ReadonlyArray<PickGroup>,
  search: string,
): ReadonlyArray<PickGroup> => {
  const words = search.toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return groups;
  return groups.flatMap((group) => {
    const servers = group.servers.filter(({ name, from }) => {
      const text = `${group.name} ${from ?? ""} ${name}`.toLowerCase();
      return words.every((word) => text.includes(word));
    });
    return servers.length === 0 ? [] : [{ ...group, servers }];
  });
};

type Picked = ReadonlyArray<Ids.UnitId>;

const pickable = ({ servers }: PickGroup, selected: Picked) =>
  servers.filter(({ id, blocked }) => blocked === null || selected.includes(id));

export const pickedOf = (group: PickGroup, selected: Picked) => {
  const free = pickable(group, selected);
  const count = group.servers.filter(({ id }) => selected.includes(id)).length;
  const all = free.length > 0 && count === free.length;
  return { count, all, some: count > 0 && !all, none: free.length === 0 };
};

export const toggled = (selected: Picked, id: Ids.UnitId): Picked =>
  selected.includes(id) ? selected.filter((each) => each !== id) : [...selected, id];

export const toggledGroup = (selected: Picked, group: PickGroup): Picked => {
  const ids = pickable(group, selected).map(({ id }) => id);
  const rest = selected.filter((id) => !ids.includes(id));
  return pickedOf(group, selected).all ? rest : [...rest, ...ids];
};
