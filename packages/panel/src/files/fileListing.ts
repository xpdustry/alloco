import { Archives, type Files } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

type Entry = Files.FileEntry;
type Names = ReadonlyArray<string>;

export const SortKey = Schema.Literals(["name", "size", "modified"]);
export type SortKey = typeof SortKey.Type;

export const FolderSort = Schema.Struct({ by: SortKey, descending: Schema.Boolean });
export type FolderSort = typeof FolderSort.Type;

export const nextSort = (sort: FolderSort | null, by: SortKey): FolderSort | null => {
  if (sort?.by !== by) return { by, descending: false };
  return sort.descending ? null : { by, descending: true };
};

export const hasSize = ({ type, managed }: Pick<Entry, "type" | "managed">) =>
  type !== "directory" && managed !== "hidden";

const names = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

const byName = Order.make<Entry>((a, b) => {
  const order = names.compare(a.name, b.name);
  return order < 0 ? -1 : order > 0 ? 1 : 0;
});

const foldersFirst = Order.mapInput(Order.Boolean, (entry: Entry) => entry.type !== "directory");

const sizedFirst = Order.mapInput(Order.Boolean, (entry: Entry) => !hasSize(entry));

const ORDERS: Readonly<Record<SortKey, Order.Order<Entry>>> = {
  name: byName,
  size: Order.mapInput(Order.Number, (entry) => entry.size),
  modified: Order.mapInput(Order.Number, (entry) => DateTime.toEpochMillis(entry.modifiedAt)),
};

const orderOf = (sort: FolderSort | null) => {
  if (sort === null) return Order.combineAll([foldersFirst, byName]);
  const chosen = sort.descending ? Order.flip(ORDERS[sort.by]) : ORDERS[sort.by];
  return Order.combineAll(sort.by === "size" ? [sizedFirst, chosen, byName] : [chosen, byName]);
};

export const sortEntries = (entries: ReadonlyArray<Entry>, sort: FolderSort | null) =>
  Arr.sort(entries, orderOf(sort));

const isDotted = (entry: Entry) => entry.name.startsWith(".");

export const filterEntries = (
  entries: ReadonlyArray<Entry>,
  { filter, dotted }: { readonly filter: string; readonly dotted: boolean },
) => {
  const needle = filter.trim().toLowerCase();
  const matching =
    needle === "" ? entries : entries.filter(({ name }) => name.toLowerCase().includes(needle));
  const plain = matching.filter((entry) => !isDotted(entry));
  const dotCount = matching.length - plain.length;
  return dotted
    ? { shown: matching, hidden: 0, dotCount }
    : { shown: plain, hidden: dotCount, dotCount };
};

export const toggleSelected = (
  picked: Names,
  order: Names,
  { name, anchor }: { readonly name: string; readonly anchor: string | null },
): Names => {
  const to = order.indexOf(name);
  const from = anchor === null ? -1 : order.indexOf(anchor);
  const range = from < 0 ? [name] : order.slice(Math.min(from, to), Math.max(from, to) + 1);
  const rest = picked.filter((each) => !range.includes(each));
  return picked.includes(name) ? rest : [...rest, ...range];
};

export const whyNotDownloadable = (
  entries: ReadonlyArray<Pick<Entry, "type" | "managed">>,
): string | null => {
  if (entries.some(({ type }) => type !== "file"))
    return "Only files can be downloaded. Compress folders first.";
  return entries.some(({ managed }) => managed === "hidden")
    ? "The selection includes a managed file you cannot read."
    : null;
};

export const whyNotCompressible = (
  entries: ReadonlyArray<Pick<Entry, "type" | "managed">>,
): string | null => {
  if (entries.some(({ type }) => type !== "file" && type !== "directory"))
    return "Only files and folders can be compressed.";
  return entries.some(({ managed }) => managed !== undefined)
    ? "The selection includes a managed file, which archives leave out."
    : null;
};

export const isExtractable = (entry: Entry) =>
  entry.type === "file" && Archives.isArchive(entry.name);

export const relist = (picked: ReadonlyArray<Entry>, listing: Files.FileListing) => {
  const now = new Map(listing.entries.map((entry) => [entry.name, entry]));
  const entries = picked.flatMap((entry) => {
    const found = now.get(entry.name) ?? (listing.truncated ? entry : undefined);
    return found === undefined ? [] : [found];
  });
  const types = new Map(picked.map(({ name, type }) => [name, type]));
  return { entries, changed: entries.some(({ name, type }) => types.get(name) !== type) };
};

export const isSameEntry = (a: Entry | null, b: Entry | null) =>
  a !== null &&
  b !== null &&
  a.type === b.type &&
  a.size === b.size &&
  DateTime.toEpochMillis(a.modifiedAt) === DateTime.toEpochMillis(b.modifiedAt);
