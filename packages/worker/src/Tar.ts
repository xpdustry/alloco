import * as NodeStream from "node:stream";

import * as Predicate from "effect/Predicate";
import * as TarStream from "tar-stream";

import { clean, type Entry, type Kind } from "./ArchiveChecker.ts";
import { bytesOf } from "./Codecs.ts";
import { MODE_BITS, PLAIN_FILE } from "./FileModeBits.ts";
import { contentsOf, type Item } from "./SafeDirectoryTree.ts";
import { refused } from "./WorkerRefusals.ts";

const BLOCK = 512;
const END_BYTES = 2 * BLOCK;
/** What a header's octal owner and size fields hold. */
const MAX_OWNER = 0x1f_ffff;
const MAX_SIZE = 0x1_ffff_ffff;
const NAME_BYTES = 100;
/** `0xffffffff` is `(uid_t)-1`, which chown(2) reads as "leave unchanged". */
const MAX_UNIX_ID = 0xffff_fffe;

const FLAGS: { readonly [K in Kind]: string } = {
  "regular file": "0",
  "hard link": "1",
  symlink: "2",
  directory: "5",
  FIFO: "6",
};

const padding = (bytes: number) => (BLOCK - (bytes % BLOCK)) % BLOCK;

const fits = (text: string) => Buffer.byteLength(text) <= NAME_BYTES;

type Named = Pick<Entry, "kind" | "name" | "link" | "size" | "uid" | "gid">;

const pathsOf = ({ kind, name, link }: Named) => ({
  path: `./${name}${kind === "directory" && name !== "" ? "/" : ""}`,
  linkpath: kind === "hard link" ? `./${link}` : link,
});

/** The PAX records of what the plain header cannot hold. */
const paxOf = (entry: Named) => {
  const { path, linkpath } = pathsOf(entry);
  const records = [
    ...(fits(path) ? [] : [` path=${path}\n`]),
    ...(fits(linkpath) ? [] : [` linkpath=${linkpath}\n`]),
    ...(entry.uid > MAX_OWNER ? [` uid=${entry.uid}\n`] : []),
    ...(entry.gid > MAX_OWNER ? [` gid=${entry.gid}\n`] : []),
    ...(entry.size > MAX_SIZE ? [` size=${entry.size}\n`] : []),
  ];
  return records
    .map((record) => {
      // A record starts with its length, which counts its own digits.
      const bytes = Buffer.byteLength(record);
      const digits = String(bytes + String(bytes).length).length;
      return `${bytes + digits}${record}`;
    })
    .join("");
};

const blockOf = (
  flag: string,
  fields: { readonly path: string; readonly linkpath?: string; readonly size: number },
  { mode = 0, uid = 0, gid = 0, mtime }: Partial<Entry> = {},
) => {
  const block = Buffer.alloc(BLOCK);
  const octal = (value: number, at: number, digits: number) =>
    block.write(value.toString(8).padStart(digits, "0"), at, "latin1");
  block.write(fields.path, 0, NAME_BYTES);
  octal(mode, 100, 7);
  octal(uid > MAX_OWNER ? 0 : uid, 108, 7);
  octal(gid > MAX_OWNER ? 0 : gid, 116, 7);
  octal(fields.size > MAX_SIZE ? 0 : fields.size, 124, 11);
  octal(Math.max(0, Math.floor((mtime?.getTime() ?? 0) / 1000)), 136, 11);
  block.write(`        ${flag}`, 148, "latin1");
  block.write(fields.linkpath ?? "", 157, NAME_BYTES);
  block.write("ustar\x0000", 257, "latin1");
  octal(
    block.reduce((sum, byte) => sum + byte, 0),
    148,
    6,
  );
  block.writeUInt8(0, 154);
  return block;
};

const headerOf = (entry: Entry) => {
  const pax = Buffer.from(paxOf(entry));
  const header = blockOf(FLAGS[entry.kind], { ...pathsOf(entry), size: entry.size }, entry);
  if (pax.length === 0) return header;
  const extended = blockOf("x", { path: "PaxHeader", size: pax.length }, { mode: PLAIN_FILE });
  return Buffer.concat([extended, pax, Buffer.alloc(padding(pax.length)), header]);
};

/** The tar of `items`, each named under `./`. */
export const tarOf = async function* (
  items: Iterable<Item> | AsyncIterable<Item>,
  read?: (bytes: number) => void,
): AsyncGenerator<Uint8Array> {
  for await (const item of items) {
    yield headerOf(item.entry);
    yield* contentsOf(item, read);
    yield Buffer.alloc(padding(item.entry.size));
  }
  yield Buffer.alloc(END_BYTES);
};

const entryBytes = (entry: Named) => {
  const pax = Buffer.byteLength(paxOf(entry));
  const extended = pax === 0 ? 0 : BLOCK + pax + padding(pax);
  return extended + BLOCK + entry.size + padding(entry.size);
};

export interface Walked {
  readonly type: "directory" | "file" | "symlink" | "fifo" | "other";
  readonly size: number;
  readonly uid: number;
  readonly gid: number;
  readonly nlink: number;
  readonly inode: string;
}

/**
 * The most a walked tree takes as a tar. A file with several names counts once, and each of its
 * names as a link to the longest one, as the walk does not say which comes first.
 */
export const archiveTally = () => {
  let total = END_BYTES;
  const linked = new Map<string, { longest: string; readonly names: Array<Named> }>();
  const visit = (relative: Uint8Array, { type, size, uid, gid, nlink, inode }: Walked) => {
    if (type === "other") return;
    const plain = { name: Buffer.from(relative).toString("utf8"), uid, gid, size: 0, link: "" };
    if (type === "directory") total += entryBytes({ ...plain, kind: "directory" });
    else if (type === "fifo") total += entryBytes({ ...plain, kind: "FIFO" });
    else if (type === "symlink") {
      total += entryBytes({ ...plain, kind: "symlink", link: "x".repeat(size) });
    } else if (nlink < 2) total += entryBytes({ ...plain, kind: "regular file", size });
    else {
      const found = linked.get(inode) ?? { longest: "", names: [] };
      if (found.names.length === 0) total += size + padding(size);
      if (plain.name.length > found.longest.length) found.longest = plain.name;
      found.names.push({ ...plain, kind: "hard link" });
      linked.set(inode, found);
    }
  };
  const bytes = () => {
    let sum = total;
    for (const { longest, names } of linked.values()) {
      for (const name of names) sum += entryBytes({ ...name, link: longest });
    }
    return sum;
  };
  return { visit, bytes };
};

const KINDS = new Map<unknown, Kind>([
  ["file", "regular file"],
  ["directory", "directory"],
  ["symlink", "symlink"],
  ["link", "hard link"],
  ["fifo", "FIFO"],
]);

/** PAX owners stand over the header's. */
const ownerOf = (header: TarStream.Header, key: "uid" | "gid") => {
  const { pax } = header;
  const id = Predicate.isObject(pax) && key in pax ? Number(pax[key]) : header[key];
  if (Number.isSafeInteger(id) && id >= 0 && id <= MAX_UNIX_ID) return id;
  throw refused(header.name, "the owner is out of range");
};

export const fromTar = (header: TarStream.Header): Entry => {
  const { linkname, size } = header;
  const kind = KINDS.get(header.type);
  if (kind === undefined) throw refused(header.name, `${String(header.type)} entries are refused`);
  if (
    Predicate.isObject(header.pax) &&
    Object.keys(header.pax).some((k) => k.startsWith("GNU.sparse."))
  ) {
    throw refused(header.name, "sparse files are refused");
  }
  if (!Number.isSafeInteger(size) || size < 0 || (kind !== "regular file" && size !== 0)) {
    throw refused(header.name, "the size makes no sense");
  }
  return {
    name: clean(header.name),
    kind,
    mode: header.mode & MODE_BITS,
    uid: ownerOf(header, "uid"),
    gid: ownerOf(header, "gid"),
    size,
    link: kind === "hard link" ? clean(linkname ?? "") : kind === "symlink" ? (linkname ?? "") : "",
    mtime: header.mtime,
  };
};

export type Take = (entry: Entry, contents: AsyncIterable<Uint8Array>) => Promise<void>;

export const readTar = async (source: AsyncIterable<Uint8Array>, take: Take) => {
  const extract = TarStream.extract();
  const input = NodeStream.Readable.from(source, { objectMode: false });
  // What fails it also ends the loop below, which throws it.
  input.on("error", (error) => extract.destroy(error));
  input.pipe(extract);
  try {
    for await (const contents of extract) {
      await take(fromTar(contents.header), bytesOf(contents));
      contents.resume();
    }
  } finally {
    input.destroy();
  }
};
