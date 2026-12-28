import { Permissions } from "@alloco/contract";

export type Permission = Permissions.PermissionId;
export type GroupId = Permissions.GroupId;

type Entry = Permissions.Permission;

export const GROUP_IDS: ReadonlyArray<GroupId> = Permissions.GROUPS.map((group) => group.id);

const groupLabel = (id: GroupId) =>
  Permissions.GROUPS.find((group) => group.id === id)?.label ?? id;

const parentOf = (entry: Entry): Permission | null =>
  entry.includes.find((id) => Permissions.permissionOf(id).group === entry.group) ?? null;

const inGroup = (group: GroupId) =>
  Permissions.PERMISSIONS.filter((entry) => entry.group === group);

export const isFloor = (id: Permission) => Permissions.permissionOf(id).floor;

export const settled = (held: Iterable<Permission>, elsewhere = false): ReadonlySet<Permission> => {
  const all = [...held];
  const rest = Permissions.closed(all);
  if (rest.size > 0 || elsewhere) return rest;
  const floor = Permissions.FLOOR.find((id) => all.includes(id));
  return new Set(floor === undefined ? [] : [floor]);
};

export const brought = (held: ReadonlySet<Permission>, id: Permission, elsewhere = false) =>
  isFloor(id) && (elsewhere || [...held].some((each) => each !== id));

export const blockedWith =
  (held: ReadonlySet<Permission>, blocked: (id: Permission) => string | null) =>
  (id: Permission): string | null =>
    blocked(id) ??
    [...Permissions.closed([id])]
      .filter((each) => each !== id && !held.has(each))
      .map(blocked)
      .find((reason) => reason !== null) ??
    null;

export const ticked = (held: ReadonlySet<Permission>, id: Permission, elsewhere = false) =>
  settled([...held, id], elsewhere);

export const unticked = (held: ReadonlySet<Permission>, id: Permission, elsewhere = false) =>
  settled(
    [...held].filter((each) => each !== id && !Permissions.closed([each]).has(id)),
    elsewhere,
  );

export interface Picked {
  readonly held: ReadonlySet<Permission>;
  readonly along: ReadonlySet<Permission>;
}

export const pickedOn = (
  held: ReadonlySet<Permission>,
  ids: ReadonlyArray<Permission>,
  along: ReadonlySet<Permission>,
  elsewhere = false,
): Picked => {
  const next = ids.reduce((sum, id) => ticked(sum, id, elsewhere), held);
  const came = [...along, ...[...next].filter((id) => !held.has(id))];
  return { held: next, along: new Set(came.filter((id) => next.has(id) && !ids.includes(id))) };
};

export const droppedFrom = (
  held: ReadonlySet<Permission>,
  ids: ReadonlyArray<Permission>,
  along: ReadonlySet<Permission>,
  elsewhere = false,
): Picked => {
  const rest = ids.reduce((sum, id) => unticked(sum, id, elsewhere), held);
  const brought = Permissions.closed([...rest].filter((id) => !along.has(id)));
  const next = settled(
    [...rest].filter((id) => !along.has(id) || brought.has(id)),
    elsewhere,
  );
  return { held: next, along: new Set([...along].filter((id) => next.has(id))) };
};

export const beyondOf = (id: Permission, listed: (id: Permission) => boolean) => {
  const { group } = Permissions.permissionOf(id);
  return Permissions.sorted(Permissions.closed([id])).flatMap((other) => {
    const entry = Permissions.permissionOf(other);
    return entry.group === group || !listed(other) ? [] : [entry];
  });
};

export const quoted = (labels: ReadonlyArray<string>) => {
  const each = labels.map((label) => `“${label}”`);
  return each.length < 2
    ? each.join("")
    : `${each.slice(0, -1).join(", ")} and ${each.at(-1) ?? ""}`;
};

export type Line =
  | {
      readonly kind: "group";
      readonly id: GroupId;
      readonly label: string;
      readonly depth: 0;
      readonly open: boolean;
    }
  | {
      readonly kind: "permission";
      readonly id: Permission;
      readonly entry: Entry;
      readonly depth: number;
      readonly trail: ReadonlyArray<boolean>;
      readonly last: boolean;
    };

export type PermissionLine = Extract<Line, { readonly kind: "permission" }>;

const matches = (text: string, query: string) => text.toLowerCase().includes(query);

const rowsIn = (
  group: GroupId,
  listed: (id: Permission) => boolean,
  wanted: string,
  scope: string,
): ReadonlyArray<PermissionLine> => {
  const whole = wanted === "" || matches(groupLabel(group), wanted);
  const children = (parent: Permission | null) =>
    inGroup(group).filter((entry) => parentOf(entry) === parent && listed(entry.id));
  const hit = (entry: Entry): boolean =>
    whole ||
    matches(entry.label, wanted) ||
    matches(entry.onServer, wanted) ||
    matches(Permissions.labelOn(entry.id, scope), wanted) ||
    matches(entry.warns ?? "", wanted) ||
    children(entry.id).some(hit);
  const branch = (
    entries: ReadonlyArray<Entry>,
    depth: number,
    trail: ReadonlyArray<boolean>,
  ): ReadonlyArray<PermissionLine> => {
    const kept = entries.filter(hit);
    return kept.flatMap((entry, index) => {
      const last = index === kept.length - 1;
      const line: PermissionLine = {
        kind: "permission",
        id: entry.id,
        entry: { ...entry, label: Permissions.labelOn(entry.id, scope) },
        depth,
        trail,
        last,
      };
      return [line, ...branch(children(entry.id), depth + 1, [...trail, !last])];
    });
  };
  return branch(children(null), 1, []);
};

const wantedOf = (query: string) => query.trim().toLowerCase();

export const inView = (
  group: GroupId,
  listed: (id: Permission) => boolean,
  query: string,
  scope = "",
): ReadonlyArray<Permission> =>
  rowsIn(group, listed, wantedOf(query), scope).map((line) => line.id);

export const linesOf = (
  groups: ReadonlyArray<GroupId>,
  listed: (id: Permission) => boolean,
  isOpen: (group: GroupId) => boolean,
  query: string,
  scope = "",
): ReadonlyArray<Line> => {
  const wanted = wantedOf(query);
  return groups.flatMap((group): ReadonlyArray<Line> => {
    const rows = rowsIn(group, listed, wanted, scope);
    if (rows.length === 0) return [];
    const open = wanted !== "" || isOpen(group);
    return [
      { kind: "group", id: group, label: groupLabel(group), depth: 0, open },
      ...(open ? rows : []),
    ];
  });
};

export const countIn = (
  group: GroupId,
  held: ReadonlySet<Permission>,
  listed: (id: Permission) => boolean,
  query = "",
  elsewhere = false,
  scope = "",
) => {
  const all = inView(group, listed, query, scope);
  const on = all.filter((id) => held.has(id) || brought(held, id, elsewhere));
  return { held: on.length, total: all.length };
};

export const tallyOf = (
  held: ReadonlySet<Permission>,
  listed: (id: Permission) => boolean,
  elsewhere = false,
  groups: ReadonlyArray<GroupId> = GROUP_IDS,
) =>
  groups.reduce(
    (sum, group) => {
      const each = countIn(group, held, listed, "", elsewhere);
      return { held: sum.held + each.held, total: sum.total + each.total };
    },
    { held: 0, total: 0 },
  );

export type TickState = "on" | "off" | "some";

export const stateOf = ({ held, total }: { readonly held: number; readonly total: number }) => {
  if (held === 0) return "off";
  return held === total ? "on" : "some";
};
