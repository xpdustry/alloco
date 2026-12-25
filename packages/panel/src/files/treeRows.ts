import { joinPath, nameOf, parentOf } from "./filePaths.ts";

interface Child {
  readonly name: string;
  readonly folder: boolean;
  readonly bytes?: number;
  readonly link?: boolean;
  readonly hidden?: boolean;
}

export type Listing =
  | { readonly state: "listed"; readonly children: ReadonlyArray<Child> }
  | { readonly state: "loading" }
  | { readonly state: "failed"; readonly reason: string };

export interface Row {
  readonly status: "entry" | "failed";
  readonly path: string;
  readonly name: string;
  readonly folder: boolean;
  readonly link: boolean;
  readonly bytes: number;
  readonly hidden: boolean;
  readonly level: number;
  readonly size: number;
  readonly position: number;
  readonly parent: string | null;
  readonly root: number | null;
  readonly empty: number | null;
}

export const isBelowRow = (path: string, folder: string) =>
  path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

const byKind = (a: Child, b: Child) =>
  a.folder === b.folder ? a.name.localeCompare(b.name) : a.folder ? -1 : 1;

const failedRow = (directory: string, level: number, reason: string): Row => ({
  status: "failed",
  path: `${directory}\n`,
  name: reason,
  folder: false,
  link: false,
  bytes: 0,
  hidden: false,
  level,
  size: 1,
  position: 1,
  parent: directory,
  root: null,
  empty: null,
});

interface View {
  readonly extra: ReadonlyArray<string>;
  readonly keep: ReadonlySet<string> | null;
  readonly dotted: boolean;
}

const NO_VIEW: View = { extra: [], keep: null, dotted: true };

export const hides = (path: string, kept: ReadonlyArray<string>) =>
  nameOf(path).startsWith(".") &&
  !kept.some((each) => each === path || each.startsWith(`${path}/`));

export const dottedView = (view: Omit<View, "dotted">, dotted: boolean, needle: string): View => ({
  ...view,
  dotted: dotted || needle.trim().startsWith("."),
});

const childrenOf = (
  listing: ReadonlyArray<Child>,
  directory: string,
  view: View,
  kept: ReadonlyArray<string>,
) => {
  const names = new Set(listing.map((child) => child.name));
  const extra = view.extra
    .filter((path) => parentOf(path) === directory && !names.has(nameOf(path)))
    .map((path): Child => ({ name: nameOf(path), folder: false }));
  return [...listing, ...extra].sort(byKind).filter((child) => {
    const path = joinPath(directory, child.name);
    return (view.keep?.has(path) ?? true) && (view.dotted || !hides(path, kept));
  });
};

export const isInside = (roots: ReadonlyArray<string>, path: string) =>
  roots.some((root) => path === root || path.startsWith(`${root === "/" ? "" : root}/`));

export const rowsOf = (
  roots: ReadonlyArray<string>,
  open: ReadonlySet<string>,
  listings: ReadonlyMap<string, Listing>,
  view: View = NO_VIEW,
): ReadonlyArray<Row> => {
  const rows: Row[] = [];
  const kept = [...roots, ...view.extra];
  const unfolded = (path: string) => open.has(path) || view.keep?.has(path) === true;
  const unfoldInto = (row: Row) => {
    const at = rows.push(row) - 1;
    if (row.folder && unfolded(row.path))
      rows[at] = { ...row, empty: walk(row.path, row.level + 1) };
  };
  const walk = (directory: string, level: number): number | null => {
    const listing = listings.get(directory);
    if (listing?.state === "failed") rows.push(failedRow(directory, level, listing.reason));
    if (listing?.state !== "listed") return null;
    const children = childrenOf(listing.children, directory, view, kept);
    children.forEach((child, index) => {
      const path = joinPath(directory, child.name);
      unfoldInto({
        status: "entry",
        path,
        name: child.name,
        folder: child.folder,
        link: child.link === true,
        bytes: child.bytes ?? 0,
        hidden: child.hidden === true,
        level,
        size: children.length,
        position: index + 1,
        parent: directory,
        root: null,
        empty: null,
      });
    });
    if (children.length > 0) return null;
    return childrenOf(listing.children, directory, { ...view, dotted: true }, kept).length;
  };
  const outside = view.extra.filter((path) => !isInside(roots, path)).toSorted();
  const tops: ReadonlyArray<{
    readonly path: string;
    readonly root: number | null;
    readonly folder: boolean;
  }> = [
    ...roots.map((path, index) => ({ path, root: index, folder: true })),
    ...outside.map((path) => ({ path, root: null, folder: false })),
  ].filter((top) => view.keep === null || view.keep.has(top.path));
  tops.forEach((top, index) => {
    unfoldInto({
      status: "entry",
      path: top.path,
      name: top.path,
      folder: top.folder,
      link: false,
      bytes: 0,
      hidden: false,
      level: 1,
      size: tops.length,
      position: index + 1,
      parent: null,
      root: top.root,
      empty: null,
    });
  });
  return rows;
};

export type Move =
  | { readonly kind: "focus"; readonly path: string }
  | { readonly kind: "unfold"; readonly path: string }
  | { readonly kind: "fold"; readonly path: string }
  | { readonly kind: "open"; readonly path: string }
  | null;

const focusAt = (rows: ReadonlyArray<Row>, index: number): Move => {
  const row = rows[index];
  return row === undefined ? null : { kind: "focus", path: row.path };
};

const right = (
  rows: ReadonlyArray<Row>,
  index: number,
  row: Row,
  open: ReadonlySet<string>,
): Move => {
  if (!row.folder) return null;
  if (!open.has(row.path)) return { kind: "unfold", path: row.path };
  const next = rows[index + 1];
  return next?.parent === row.path ? { kind: "focus", path: next.path } : null;
};

const left = (row: Row, open: ReadonlySet<string>): Move => {
  if (row.folder && open.has(row.path)) return { kind: "fold", path: row.path };
  return row.parent === null ? null : { kind: "focus", path: row.parent };
};

const typeAhead = (rows: ReadonlyArray<Row>, index: number, letter: string): Move => {
  const lower = letter.toLowerCase();
  const order = [...rows.slice(index + 1), ...rows.slice(0, index + 1)];
  const hit = order.find((row) => row.name.replace(/^\//u, "").toLowerCase().startsWith(lower));
  return hit === undefined ? null : { kind: "focus", path: hit.path };
};

export const moveFor = (
  rows: ReadonlyArray<Row>,
  focused: string,
  key: string,
  open: ReadonlySet<string>,
): Move => {
  const index = rows.findIndex((row) => row.path === focused);
  const row = rows[index];
  if (row === undefined) return focusAt(rows, 0);
  const moves: Readonly<Record<string, () => Move>> = {
    ArrowDown: () => focusAt(rows, index + 1),
    ArrowUp: () => focusAt(rows, index - 1),
    Home: () => focusAt(rows, 0),
    End: () => focusAt(rows, rows.length - 1),
    ArrowRight: () => right(rows, index, row, open),
    ArrowLeft: () => left(row, open),
    Enter: () => ({ kind: "open", path: row.path }),
    " ": () => ({ kind: "open", path: row.path }),
  };
  const move = moves[key];
  if (move !== undefined) return move();
  return key.length === 1 && /\S/u.test(key) ? typeAhead(rows, index, key) : null;
};

const ancestorsOf = (roots: ReadonlyArray<string>, path: string): ReadonlyArray<string> => {
  const root = roots.find(
    (each) => path === each || path.startsWith(`${each === "/" ? "" : each}/`),
  );
  if (root === undefined) return [];
  const rest = path
    .slice(root.length)
    .split("/")
    .filter((part) => part !== "");
  return [
    root,
    ...rest.slice(0, -1).map((_, index) => joinPath(root, rest.slice(0, index + 1).join("/"))),
  ];
};

export const keepOf = (roots: ReadonlyArray<string>, paths: ReadonlyArray<string>) =>
  new Set(paths.flatMap((path) => [...ancestorsOf(roots, path), path]));

export const foldersIn = (keep: ReadonlySet<string>) =>
  [...keep].filter((path) =>
    [...keep].some((other) => other.startsWith(`${path === "/" ? "" : path}/`)),
  );

export const toggled = (open: ReadonlyArray<string>, path: string, unfold: boolean) => [
  ...open.filter((each) => each !== path),
  ...(unfold ? [path] : []),
];

export const openedFor = (
  open: ReadonlyArray<string>,
  roots: ReadonlyArray<string>,
  path: string,
  folder: boolean,
): ReadonlyArray<string> => [
  ...new Set([...open, ...ancestorsOf(roots, path), ...(folder ? [path] : [])]),
];

export const matchingRows = (rows: ReadonlyArray<Row>, needle: string) => {
  if (needle === "") return rows;
  const hits = rows.filter(({ name }) => name.toLowerCase().includes(needle));
  return rows.filter(({ path }) =>
    hits.some((hit) => hit.path === path || isBelowRow(hit.path, path)),
  );
};
