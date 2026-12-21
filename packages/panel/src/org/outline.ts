/**
 * The permission catalog as an outline: one branch per group, and a permission that includes
 * another of its group hangs under it, so the tree says what holding one brings. Pure, so the
 * component only draws and a test can walk it.
 */
import { Permissions } from "@alloco/contract/pure";

export type Permission = Permissions.PermissionId;
export type GroupId = Permissions.GroupId;

type Entry = Permissions.Permission;

export const GROUP_IDS: ReadonlyArray<GroupId> = Permissions.GROUPS.map((group) => group.id);

const groupLabel = (id: GroupId) =>
  Permissions.GROUPS.find((group) => group.id === id)?.label ?? id;

/** The permission `entry` hangs under: the first it includes in its own group. */
const parentOf = (entry: Entry): Permission | null =>
  entry.includes.find((id) => Permissions.permissionOf(id).group === entry.group) ?? null;

const inGroup = (group: GroupId) =>
  Permissions.PERMISSIONS.filter((entry) => entry.group === group);

const isFloor = (id: Permission) => Permissions.permissionOf(id).floor;

/**
 * `held` as it is kept: each permission with all it includes, and a floor permission only when
 * nothing else on the place brings it, so what is shown ticked is what is stored. `elsewhere` says
 * the place is held through something the outline does not list, such as a role it cannot read.
 */
export const settled = (held: Iterable<Permission>, elsewhere = false): ReadonlySet<Permission> => {
  const all = [...held];
  const rest = Permissions.closed(all);
  if (rest.size > 0 || elsewhere) return rest;
  // Any access to a place brings every floor permission there: the first held stands for all.
  const floor = Permissions.FLOOR.find((id) => all.includes(id));
  return new Set(floor === undefined ? [] : [floor]);
};

/** Whether `id` comes with something else `held` holds: the floor, with any access to the place. */
export const brought = (held: ReadonlySet<Permission>, id: Permission, elsewhere = false) =>
  isFloor(id) && (elsewhere || [...held].some((each) => each !== id));

/** `held` with `id` and all it includes. */
export const ticked = (held: ReadonlySet<Permission>, id: Permission, elsewhere = false) =>
  settled([...held, id], elsewhere);

/** `held` without `id`, and without whatever needs it: nothing is kept that would do nothing. */
export const unticked = (held: ReadonlySet<Permission>, id: Permission, elsewhere = false) =>
  settled(
    [...held].filter((each) => each !== id && !Permissions.closed([each]).has(id)),
    elsewhere,
  );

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
      /** For each ancestor below the group, whether more of its rows follow: its rail runs on. */
      readonly trail: ReadonlyArray<boolean>;
      /** The last row of its branch: its rail ends here. */
      readonly last: boolean;
    };

export type PermissionLine = Extract<Line, { readonly kind: "permission" }>;

const matches = (text: string, query: string) => text.toLowerCase().includes(query);

/**
 * The permission rows of `group` a search keeps, folded or not: a permission that matches, what
 * hangs under one that does, and what it hangs under. Without a search, every one listed.
 */
const rowsIn = (
  group: GroupId,
  listed: (id: Permission) => boolean,
  wanted: string,
  onServer = false,
): ReadonlyArray<PermissionLine> => {
  const whole = wanted === "" || matches(groupLabel(group), wanted);
  const children = (parent: Permission | null) =>
    inGroup(group).filter((entry) => parentOf(entry) === parent && listed(entry.id));
  const hit = (entry: Entry): boolean =>
    whole ||
    matches(entry.label, wanted) ||
    matches(entry.onServer, wanted) ||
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
      const shown = onServer ? { ...entry, label: entry.onServer } : entry;
      const line: PermissionLine = {
        kind: "permission",
        id: entry.id,
        entry: shown,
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

/**
 * What a group's box acts on and counts: the rows it lists under `query`. A filter narrows it to
 * the rows on show, so a tick never reaches one nobody saw.
 */
export const inView = (
  group: GroupId,
  listed: (id: Permission) => boolean,
  query: string,
): ReadonlyArray<Permission> => rowsIn(group, listed, wantedOf(query)).map((line) => line.id);

/**
 * The rows on show, in order: every group with something `listed`, and inside an open one its
 * permissions. A search opens every group and keeps what `rowsIn` keeps.
 */
export const linesOf = (
  groups: ReadonlyArray<GroupId>,
  listed: (id: Permission) => boolean,
  isOpen: (group: GroupId) => boolean,
  query: string,
  /** Granted on a server: each permission reads as what it does there. */
  onServer = false,
): ReadonlyArray<Line> => {
  const wanted = wantedOf(query);
  return groups.flatMap((group): ReadonlyArray<Line> => {
    const rows = rowsIn(group, listed, wanted, onServer);
    if (rows.length === 0) return [];
    const open = wanted !== "" || isOpen(group);
    return [
      { kind: "group", id: group, label: groupLabel(group), depth: 0, open },
      ...(open ? rows : []),
    ];
  });
};

/** How much of `group` is held, among what it lists under `query`: the floor on wherever it comes. */
export const countIn = (
  group: GroupId,
  held: ReadonlySet<Permission>,
  listed: (id: Permission) => boolean,
  query = "",
  elsewhere = false,
) => {
  const all = inView(group, listed, query);
  const on = all.filter((id) => held.has(id) || brought(held, id, elsewhere));
  return { held: on.length, total: all.length };
};

export type TickState = "on" | "off" | "some";

export const stateOf = ({ held, total }: { readonly held: number; readonly total: number }) => {
  if (held === 0) return "off";
  return held === total ? "on" : "some";
};
