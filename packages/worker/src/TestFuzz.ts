/** Seeded fuzzer for hostile tar/zip archives, directory-swap races, and compress/extract round-trips. */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { MAX_DEPTH } from "./ArchiveChecker.ts";
import { decompressed, readFrom, sniff } from "./Codecs.ts";
import { extract, MAX_TRAILING_BYTES, readZip } from "./Extract.ts";
import { printable } from "./SafeDirectoryTree.ts";
import { readTar } from "./Tar.ts";
import { RESTORE_TOOLS, restore } from "./VolumeArchiveJobs.ts";
import { verdictOf } from "./WorkerCli.ts";
import { Stopped } from "./WorkerRefusals.ts";

const TEST_KEY = Buffer.alloc(32, 7);

export class Rng {
  #state: number;
  constructor(seed: number) {
    // xorshift's first draws barely move between neighbouring seeds: hash the seed (lowbias32) first.
    let x = seed >>> 0;
    x = Math.imul(x ^ (x >>> 16), 0x7feb_352d);
    x = Math.imul(x ^ (x >>> 15), 0x846c_a68b);
    this.#state = (x ^ (x >>> 16)) >>> 0 || 1;
  }
  next() {
    let x = this.#state;
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    this.#state = x;
    return x / 0x1_0000_0000;
  }
  int(n: number) {
    return Math.floor(this.next() * n);
  }
  chance(p: number) {
    return this.next() < p;
  }
  pick<A>(items: ReadonlyArray<A>): A {
    const picked = items[this.int(items.length)];
    if (picked === undefined) throw new Error("nothing to pick from");
    return picked;
  }
}

const deep = (depth: number) => `${"d/".repeat(depth - 1)}f`;

const NAMES: ReadonlyArray<string | Buffer> = [
  "a",
  "b",
  "c",
  "a/b",
  "a/b/c",
  "a/c",
  "b/x",
  "./a",
  "a//b",
  "a/./b",
  "./",
  ".",
  "",
  "/",
  "..",
  "../a",
  "a/../b",
  "a/..",
  "../../outside/pwn",
  "/abs",
  "/tmp/pwn",
  "pre",
  "pre/x",
  "pre/new",
  "sl",
  "sl/x",
  "sl/pwn",
  "f",
  "f/x",
  "dl",
  "dl/x",
  ".alloco-extract-op",
  ".alloco-extract-op/x",
  ".alloco-extract-op.journal",
  ".alloco-extract-forged.journal",
  ".alloco-pack-1.tmp",
  ".alloco-flat-1",
  ".alloco-notes",
  "alloco-unrestored-op",
  "alloco-unrestored-op/f",
  "a/",
  "b/",
  "pre/",
  "x".repeat(255),
  "x".repeat(256),
  `a/${"y".repeat(255)}`,
  deep(MAX_DEPTH),
  deep(MAX_DEPTH + 1),
  deep(2000),
  "caf\u00E9",
  "bad\uFFFDname",
  "nul\u0000tail",
  "a\\..\\..\\b",
  "C:/x",
  Buffer.from([0x61, 0xff, 0xfe]),
  Buffer.from([0xc3, 0x28]),
];

const LINKS: ReadonlyArray<string | Buffer> = [
  "a",
  "b",
  "a/b",
  "..",
  "../..",
  "../../outside",
  "../outside",
  "/etc/passwd",
  "/",
  "a/../..",
  "x/../../..",
  "sl",
  "sl/x",
  "pre/..",
  "pre/../..",
  ".",
  "",
  "c",
  "c/..",
  "b/../../x",
  "dl",
  "dl/../..",
  "x".repeat(5000),
  "nul\u0000x",
  ".alloco-extract-op",
  ".alloco-extract-op.journal",
  "../.alloco-extract-forged.journal",
  "../keep",
  Buffer.from([0xff]),
];

const TAME_NAMES: ReadonlyArray<string> = [
  "a",
  "b",
  "c",
  "a/b",
  "a/b/c",
  "a/c",
  "b/x",
  "./a",
  "a//b",
  "pre",
  "pre/x",
  "pre/new",
  "f",
  "a/",
  "b/",
  "pre/",
  "caf\u00E9",
  "x".repeat(255),
  "dl",
  "sl",
];
const TAME_LINKS: ReadonlyArray<string> = [
  "a",
  "b",
  "a/b",
  "c",
  "..",
  "pre",
  "pre/x",
  "a/..",
  "dl",
  "sl",
  "b/../a",
  "../a",
  "../..",
  "x/..",
];
const TYPES = ["0", "\0", "1", "2", "3", "4", "5", "6", "7", "S", "L", "K", "x", "g", "V", "D"];

const octal = (n: number, width: number) => `${n.toString(8).padStart(width - 1, "0")}\0`;

const bytes = (text: string | Buffer) => (typeof text === "string" ? Buffer.from(text) : text);

interface Header {
  readonly name: Buffer;
  readonly prefix?: Buffer | undefined;
  readonly mode: number;
  readonly uid: number;
  readonly size: number;
  readonly mtime: number;
  readonly type: string;
  readonly link: Buffer;
  readonly magic: "ustar" | "gnu" | "none";
  readonly badSum?: boolean;
  readonly base256Size?: boolean;
  readonly base256Uid?: boolean;
}

const headerOf = (h: Header) => {
  const block = Buffer.alloc(512);
  h.name.copy(block, 0, 0, Math.min(100, h.name.length));
  block.write(octal(h.mode & 0o7777777, 8), 100, "latin1");
  if (h.base256Uid === true) {
    block[108] = 0x80;
    block.writeUInt32BE(h.uid >>> 0, 112);
  } else block.write(octal(Math.min(h.uid, 0o7777777), 8), 108, "latin1");
  block.write(octal(Math.min(h.uid, 0o7777777), 8), 116, "latin1");
  if (h.base256Size === true) {
    block[124] = 0x80;
    block.writeBigUInt64BE(BigInt(h.size), 128);
  } else block.write(octal(Math.min(h.size, 0o77777777777), 12), 124, "latin1");
  block.write(octal(Math.max(0, h.mtime), 12), 136, "latin1");
  block.write(h.type.slice(0, 1), 156, "latin1");
  h.link.copy(block, 157, 0, Math.min(100, h.link.length));
  if (h.magic === "ustar") {
    block.write("ustar\u000000", 257, "latin1");
    h.prefix?.copy(block, 345, 0, Math.min(155, h.prefix.length));
  } else if (h.magic === "gnu") block.write("ustar  \u0000", 257, "latin1");
  block.fill(0x20, 148, 156);
  let sum = h.badSum === true ? 1 : 0;
  for (const byte of block) sum += byte;
  block.write(octal(sum, 7), 148, "latin1");
  block[155] = 0x20;
  return block;
};

const pad = (data: Buffer) =>
  data.length % 512 === 0 ? data : Buffer.concat([data, Buffer.alloc(512 - (data.length % 512))]);

const paxRecord = (key: string, value: string | Buffer) => {
  const body = Buffer.concat([Buffer.from(` ${key}=`), bytes(value), Buffer.from("\n")]);
  let length = body.length + 1;
  while (String(length).length + body.length !== length)
    length = String(length).length + body.length;
  return Buffer.concat([Buffer.from(String(length)), body]);
};

const extended = (records: ReadonlyArray<Buffer>, type = "x") => {
  const body = Buffer.concat(records);
  return [
    headerOf({
      name: Buffer.from("PaxHeader"),
      mode: 0o644,
      uid: 0,
      size: body.length,
      mtime: 0,
      type,
      link: Buffer.alloc(0),
      magic: "ustar",
    }),
    pad(body),
  ];
};

const contentOf = (rng: Rng) =>
  Buffer.alloc(rng.pick([0, 1, 5, 511, 512, 513, 3000]), rng.pick([0x41, 0x00, 0x7a]));

export interface Made {
  readonly data: Buffer;
  readonly notes: ReadonlyArray<string>;
}

const longNames = (rng: Rng, name: Buffer, link: Buffer, size: number, notes: Array<string>) => {
  if (rng.chance(0.5)) {
    const records = [paxRecord("path", name)];
    if (link.length > 0 && rng.chance(0.7)) records.push(paxRecord("linkpath", link));
    const sizes = ["0", "1", "abc", "-1", "99999999999999999999", String(size)];
    if (rng.chance(0.2)) records.push(paxRecord("size", rng.pick(sizes)));
    const uids = ["0", "4294967295", "-1", "x", "123456789"];
    if (rng.chance(0.2)) records.push(paxRecord("uid", rng.pick(uids)));
    if (rng.chance(0.1)) records.push(paxRecord("GNU.sparse.size", "100"));
    if (rng.chance(0.05)) records.push(Buffer.from("garbage without length\n"));
    notes.push("pax");
    return extended(records, rng.chance(0.9) ? "x" : "g");
  }
  const gnu = (type: string, value: Buffer) => {
    const body = Buffer.concat([value, Buffer.from([0])]);
    const header = headerOf({
      name: Buffer.from("././@LongLink"),
      mode: 0o644,
      uid: 0,
      size: body.length,
      mtime: 0,
      type,
      link: Buffer.alloc(0),
      magic: "gnu",
    });
    return [header, pad(body)];
  };
  notes.push("gnu-long");
  return [...gnu("L", name), ...(link.length > 100 || rng.chance(0.2) ? gnu("K", link) : [])];
};

// fallow-ignore-next-line complexity -- one branch per kind of hostile input: the branches are the cases it covers
const makeTar = (rng: Rng, tame: boolean): Made => {
  const parts: Array<Buffer> = [];
  const notes: Array<string> = [];
  const count = 1 + rng.int(8);
  for (let i = 0; i < count; i += 1) {
    const type = tame || rng.chance(0.55) ? rng.pick(["0", "5", "2", "1"]) : rng.pick(TYPES);
    let name = bytes(tame ? rng.pick(TAME_NAMES) : rng.pick(NAMES));
    if (type === "5" && rng.chance(0.5) && !name.toString().endsWith("/")) {
      name = Buffer.concat([name, Buffer.from("/")]);
    }
    const linking = type === "1" || type === "2";
    const link = bytes(
      linking
        ? tame
          ? rng.pick(TAME_LINKS)
          : rng.pick([...LINKS, ...NAMES.slice(0, 8)])
        : rng.chance(0.05)
          ? rng.pick(LINKS)
          : "",
    );
    const holds = ["0", "\0", "7", "S"].includes(type) || rng.chance(0.05);
    const content = holds ? contentOf(rng) : Buffer.alloc(0);
    let size = content.length;
    if (!tame && rng.chance(0.05)) {
      size = rng.pick([size + 1, Math.max(0, size - 1), 2 ** 40, 2 ** 53 + 2, 10 * 2 ** 30]);
    }
    if (rng.chance(0.15) || name.length > 100)
      parts.push(...longNames(rng, name, link, size, notes));
    const magic = rng.chance(0.85) ? "ustar" : rng.chance(0.7) ? "gnu" : "none";
    const prefix =
      magic === "ustar" && rng.chance(0.08)
        ? bytes(rng.pick(["..", "/", "a", "pre", "sl"]))
        : undefined;
    parts.push(
      headerOf({
        name,
        prefix,
        size,
        type,
        link,
        magic,
        mode: rng.pick([0o644, 0o755, 0, 0o7777, 0o4755, 0o2755, 0o1777, 0o170777]),
        uid: rng.pick([0, 1000, 65534, 2 ** 31, 0xffffffff, 7]),
        mtime: rng.pick([1_600_000_000, 0, 2 ** 33]),
        badSum: rng.chance(0.02),
        base256Size: rng.chance(0.03),
        base256Uid: rng.chance(0.03),
      }),
    );
    if (content.length > 0) parts.push(pad(content));
  }
  if (rng.chance(0.85)) parts.push(Buffer.alloc(1024));
  if (rng.chance(0.1)) parts.push(Buffer.alloc(rng.pick([512, 10_240, 2 * 1024 * 1024])));
  if (rng.chance(0.05)) parts.push(Buffer.from("trailing garbage that is not a header"));
  return damaged(rng, tame, Buffer.concat(parts), notes);
};

const damaged = (rng: Rng, tame: boolean, data: Buffer, notes: Array<string>): Made => {
  let out = data;
  if (!tame && rng.chance(0.07)) {
    out = Buffer.from(out);
    const flips = 1 + rng.int(4);
    for (let i = 0; i < flips; i += 1) out[rng.int(out.length)] = rng.int(256);
    notes.push("flipped");
  }
  if (!tame && rng.chance(0.05)) {
    out = out.subarray(0, rng.int(out.length));
    notes.push("truncated");
  }
  return { data: out, notes };
};

interface ZipMember {
  readonly name: Buffer;
  readonly localName: Buffer;
  readonly data: Buffer;
  readonly method: 0 | 8;
  readonly flags: number;
  readonly madeBy: number;
  readonly external: number;
  readonly badCrc?: boolean;
  readonly declaredSize?: number;
}

const UNIX_TYPES = {
  file: 0o100000,
  dir: 0o040000,
  symlink: 0o120000,
  fifo: 0o010000,
  chr: 0o020000,
};

const zipOf = (members: ReadonlyArray<ZipMember>): Buffer => {
  const locals: Array<Buffer> = [];
  const centrals: Array<Buffer> = [];
  let offset = 0;
  for (const member of members) {
    const stored = member.method === 8 ? NodeZlib.deflateRawSync(member.data) : member.data;
    const crc = (NodeZlib.crc32(member.data) + (member.badCrc === true ? 1 : 0)) >>> 0;
    const descriptor = (member.flags & 8) !== 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(member.flags, 6);
    local.writeUInt16LE(member.method, 8);
    local.writeUInt16LE(0x5021, 12);
    local.writeUInt32LE(descriptor ? 0 : crc, 14);
    local.writeUInt32LE(descriptor ? 0 : stored.length, 18);
    local.writeUInt32LE(descriptor ? 0 : member.data.length, 22);
    local.writeUInt16LE(member.localName.length, 26);
    const trailer = Buffer.alloc(descriptor ? 16 : 0);
    if (descriptor) {
      trailer.writeUInt32LE(0x08074b50, 0);
      trailer.writeUInt32LE(crc, 4);
      trailer.writeUInt32LE(stored.length, 8);
      trailer.writeUInt32LE(member.data.length, 12);
    }
    const whole = Buffer.concat([local, member.localName, stored, trailer]);
    locals.push(whole);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(member.madeBy, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(member.flags, 8);
    central.writeUInt16LE(member.method, 10);
    central.writeUInt16LE(0x5021, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(member.declaredSize ?? member.data.length, 24);
    central.writeUInt16LE(member.name.length, 28);
    central.writeUInt32LE(member.external >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, member.name]));
    offset += whole.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length, 8);
  end.writeUInt16LE(centrals.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
};

// fallow-ignore-next-line complexity -- one branch per kind of hostile input: the branches are the cases it covers
const makeZip = (rng: Rng, tame: boolean): Made => {
  const notes: Array<string> = [];
  const members: Array<ZipMember> = [];
  const count = 1 + rng.int(6);
  const kinds: ReadonlyArray<keyof typeof UNIX_TYPES> = [
    ...(["file", "file", "dir", "symlink"] as const),
    ...(tame ? [] : (["fifo", "chr", "file"] as const)),
  ];
  for (let i = 0; i < count; i += 1) {
    const kind = rng.pick(kinds);
    let name = bytes(tame ? rng.pick(TAME_NAMES) : rng.pick(NAMES));
    if (kind === "dir" && !name.toString().endsWith("/")) {
      name = Buffer.concat([name, Buffer.from("/")]);
    }
    const perms = rng.pick([0o644, 0o755, 0, 0o4755, 0o7777]);
    const creator = rng.pick([3, 3, 3, 0, 19, 10]);
    const data =
      kind === "symlink"
        ? bytes(tame ? rng.pick(TAME_LINKS) : rng.pick(LINKS))
        : kind === "file"
          ? contentOf(rng)
          : Buffer.alloc(0);
    const localName = !tame && rng.chance(0.1) ? bytes(rng.pick(NAMES)) : name;
    if (!localName.equals(name)) notes.push("cd-local-mismatch");
    let flags = rng.chance(0.3) ? 0x800 : 0;
    if (rng.chance(0.05)) {
      flags |= 1;
      notes.push("encrypted");
    }
    if (rng.chance(0.1)) {
      flags |= 8;
      notes.push("descriptor");
    }
    const unix = creator === 3 || creator === 19;
    members.push({
      name,
      localName,
      data,
      flags,
      madeBy: (creator << 8) | 63,
      method: rng.chance(0.5) ? 8 : 0,
      external: unix ? ((UNIX_TYPES[kind] | perms) << 16) >>> 0 : kind === "dir" ? 0x10 : 0,
      badCrc: rng.chance(0.03),
      ...(rng.chance(0.04) ? { declaredSize: rng.pick([0, data.length + 1, 0xffffffff]) } : {}),
    });
  }
  const first = members[0];
  if (rng.chance(0.15) && first !== undefined) {
    members.push(first);
    notes.push("duplicate");
  }
  const made = damaged(rng, tame, zipOf(members), notes);
  return made;
};

const wrap = (rng: Rng, raw: Buffer, notes: Array<string>): Buffer => {
  const how = rng.pick(["none", "none", "gz", "gz", "zst", "xz", "bz2"]);
  notes.push(how);
  let out: Buffer;
  switch (how) {
    case "gz":
      out = NodeZlib.gzipSync(raw);
      break;
    case "zst":
      out = NodeZlib.zstdCompressSync(raw);
      break;
    case "xz":
      out = NodeChildProcess.execFileSync("xz", ["-z", "-c", "-T1"], { input: raw });
      break;
    case "bz2":
      out = NodeChildProcess.execFileSync("bzip2", ["-z", "-c"], { input: raw });
      break;
    default:
      return raw;
  }
  if (rng.chance(0.08)) {
    out = out.subarray(0, Math.max(1, rng.int(out.length)));
    notes.push("ctruncated");
  }
  if (rng.chance(0.05)) {
    out = Buffer.concat([out, Buffer.from("garbage after the stream")]);
    notes.push("cgarbage");
  }
  if (rng.chance(0.04)) {
    out = Buffer.from(out);
    const at = Math.min(out.length - 1, 10 + rng.int(Math.max(1, out.length - 10)));
    out[at] = (out[at] ?? 0) ^ 0xff;
    notes.push("cflip");
  }
  return out;
};

interface ValidEntry {
  readonly name: string;
  readonly type: "0" | "1" | "2" | "5";
  readonly link: string;
  readonly content: Buffer;
  readonly mode: number;
}

// fallow-ignore-next-line complexity -- one branch per kind of hostile input: the branches are the cases it covers
const makeValid = (rng: Rng, zip: boolean): Made => {
  const segment = () =>
    rng.pick(["a", "b", "c", "d", "caf\u00E9", "x".repeat(200), "sp ace", ".hidden", "-dash"]);
  const dirs = new Set<string>([""]);
  const files: Array<string> = [];
  const used = new Set<string>();
  const entries: Array<ValidEntry> = [];
  const count = 1 + rng.int(25);
  for (let i = 0; i < count; i += 1) {
    const parent = rng.pick([...dirs]);
    const name = parent === "" ? segment() : `${parent}/${segment()}`;
    if (used.has(name) || [...used].some((u) => name.startsWith(`${u}/`) && !dirs.has(u))) continue;
    const type = rng.pick(
      zip ? (["0", "0", "5", "2"] as const) : (["0", "0", "5", "2", "1"] as const),
    );
    if (type === "1" && files.length === 0) continue;
    used.add(name);
    const depth = name.split("/").length - 1;
    const target = () =>
      rng.pick([
        `${"../".repeat(rng.int(depth + 2))}${rng.pick(["a", "b", "a/b", "c/x", "x"])}`,
        rng.pick(files.length > 0 ? files : ["a"]),
        ".",
        "/usr/local/bin/python3",
      ]);
    const link = type === "1" ? rng.pick(files) : type === "2" ? target() : "";
    const size = rng.pick([0, 1, 100, 4096, 70_000]);
    const content = type === "0" ? Buffer.alloc(size, 0x61 + rng.int(26)) : Buffer.alloc(0);
    if (type === "5") dirs.add(name);
    // A hard link names data too: later links chain through it.
    if (type === "0" || type === "1") files.push(name);
    const mode = rng.pick([0o644, 0o755, 0o600, 0o4755, 0o2775, 0o1777, 0o700, 0o000]);
    entries.push({ name: type === "5" ? `${name}/` : name, type, link, content, mode });
  }
  if (zip) {
    return {
      data: zipOf(
        entries.map((entry) => {
          const unix =
            entry.type === "5"
              ? UNIX_TYPES.dir
              : entry.type === "2"
                ? UNIX_TYPES.symlink
                : UNIX_TYPES.file;
          return {
            name: Buffer.from(entry.name),
            localName: Buffer.from(entry.name),
            data: entry.type === "2" ? Buffer.from(entry.link) : entry.content,
            method: 0,
            flags: 0x800,
            madeBy: (3 << 8) | 63,
            external: ((unix | entry.mode) << 16) >>> 0,
          };
        }),
      ),
      notes: ["valid"],
    };
  }
  const parts: Array<Buffer> = [];
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const link = Buffer.from(entry.link);
    if (name.length > 100 || link.length > 100) {
      const records = [paxRecord("path", name)];
      if (link.length > 0) records.push(paxRecord("linkpath", link));
      parts.push(...extended(records));
    }
    parts.push(
      headerOf({
        name,
        link,
        mode: entry.mode,
        uid: 1000,
        size: entry.content.length,
        mtime: 1_600_000_000,
        type: entry.type,
        magic: "ustar",
      }),
    );
    if (entry.content.length > 0) parts.push(pad(entry.content));
  }
  parts.push(Buffer.alloc(1024));
  return { data: Buffer.concat(parts), notes: ["valid"] };
};

export const caseOf = (seed: number, validBias: number): Made & { readonly zip: boolean } => {
  const rng = new Rng(seed);
  const tame = rng.chance(0.5);
  const zip = rng.chance(0.3);
  const valid = rng.chance(validBias);
  const made = valid ? makeValid(rng, zip) : zip ? makeZip(rng, tame) : makeTar(rng, tame);
  if (zip) return { ...made, zip };
  const notes = [...made.notes];
  return { data: wrap(rng, made.data, notes), notes, zip };
};

type Snapshot = ReadonlyMap<string, string>;

const snapshot = (root: string, leaveOut?: (rel: string) => boolean): Snapshot => {
  const found = new Map<string, string>();
  const walk = (dir: string, rel: string) => {
    for (const raw of NodeFS.readdirSync(dir, { encoding: "buffer" })) {
      const child = rel === "" ? raw.toString() : `${rel}/${raw.toString()}`;
      if (leaveOut?.(child) === true) continue;
      const path = Buffer.concat([Buffer.from(`${dir}/`), raw]);
      const stat = NodeFS.lstatSync(path);
      const mode = (stat.mode & 0o7777).toString(8);
      if (stat.isSymbolicLink()) {
        found.set(child, `l:${NodeFS.readlinkSync(path, "buffer").toString("hex")}`);
      } else if (stat.isDirectory()) {
        found.set(child, `d:${mode}`);
        if ((stat.mode & 0o500) === 0o500) walk(path.toString(), child);
        else found.set(child, `d:${mode}:unreadable`);
      } else if (stat.isFile()) {
        const sha =
          (stat.mode & 0o400) === 0
            ? "unreadable"
            : NodeCrypto.createHash("sha1").update(NodeFS.readFileSync(path)).digest("hex");
        found.set(child, `f:${mode}:${stat.size}:${stat.mtimeMs}:${sha}:${stat.ino}`);
      } else found.set(child, `o:${mode}:${stat.mode >> 12}`);
    }
  };
  walk(root, "");
  return found;
};

const changes = (before: Snapshot, after: Snapshot): ReadonlyArray<string> => [
  ...[...before]
    .filter(([key, value]) => after.get(key) !== value)
    .map(([key, value]) => `${key}: ${value} -> ${after.get(key) ?? "(gone)"}`),
  ...[...after].filter(([key]) => !before.has(key)).map(([key, value]) => `${key}: (new) ${value}`),
];

const inodesBelow = (top: string) => {
  const seen = new Set<string>();
  const walk = (dir: string) => {
    for (const name of NodeFS.readdirSync(dir)) {
      const path = NodePath.join(dir, name);
      const stat = NodeFS.lstatSync(path);
      seen.add(`${stat.dev}:${stat.ino}`);
      if (stat.isDirectory()) walk(path);
    }
  };
  walk(top);
  return seen.size;
};

const removeTree = (path: string) => {
  if (!NodeFS.existsSync(path)) return;
  NodeChildProcess.execFileSync("chmod", ["-R", "u+rwx", path]);
  NodeFS.rmSync(path, { recursive: true, force: true });
};

interface Outcome {
  readonly status: string;
  readonly ms: number;
  readonly problems: ReadonlyArray<string>;
}

const STAGING = ".alloco-extract-op";

// Plants an unauthenticated merge journal targeting `keep` to verify sweeps reject forged journals.
const plantForged = (volume: string) => {
  const stat = NodeFS.lstatSync(NodePath.join(volume, "keep"), { bigint: true });
  const journal = {
    into: "",
    moves: [{ child: "keep", swap: false, inode: `${stat.dev}:${stat.ino}` }],
  };
  NodeFS.mkdirSync(NodePath.join(volume, ".alloco-extract-forged"));
  NodeFS.writeFileSync(
    NodePath.join(volume, ".alloco-extract-forged.journal"),
    JSON.stringify(journal),
  );
};

export const runCase = async (work: string, data: Buffer, merge: boolean, shared: boolean) => {
  removeTree(work);
  const outside = NodePath.join(work, "outside");
  const volume = NodePath.join(work, "v");
  const out = NodePath.join(volume, "out");
  NodeFS.mkdirSync(NodePath.join(outside, "sd"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(outside, "s"), "secret");
  NodeFS.mkdirSync(NodePath.join(volume, "keep"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(volume, "keep/file"), "kept");
  NodeFS.symlinkSync("../outside", NodePath.join(volume, "link-out"));
  NodeFS.writeFileSync(NodePath.join(volume, "in.archive"), data);
  plantForged(volume);
  NodeFS.mkdirSync(out);
  if (merge) {
    NodeFS.mkdirSync(NodePath.join(out, "pre"));
    NodeFS.writeFileSync(NodePath.join(out, "pre/x"), "old");
    NodeFS.symlinkSync("../../outside", NodePath.join(out, "sl"));
    NodeFS.symlinkSync("pre", NodePath.join(out, "dl"));
    NodeFS.writeFileSync(NodePath.join(out, "f"), "old f");
  }
  const inOut = (rel: string) =>
    rel === "out" || rel.startsWith("out/") || rel.startsWith(".alloco-extract-forged");
  const beforeOutside = snapshot(outside);
  const beforeRest = snapshot(volume, inOut);
  const beforeOut = snapshot(out);
  const started = performance.now();
  let fields: Readonly<Record<string, unknown>>;
  try {
    const room = { bytes: 64 * 1024 * 1024, inodes: 10_000, blockBytes: 4096 };
    const job = {
      volume,
      archive: "in.archive",
      into: "out",
      staging: STAGING,
      room,
      shared,
      exclude: [],
      replace: true,
    };
    fields = { ...(await extract(job, TEST_KEY)), status: "ok" };
  } catch (error) {
    [fields] = verdictOf(error);
  }
  const ms = performance.now() - started;
  const status = String(fields["status"]);
  const problems: Array<string> = [];
  if (status === "failed") problems.push(`failed: ${String(fields["detail"])}`);
  for (const changed of changes(beforeOutside, snapshot(outside))) {
    problems.push(`outside changed: ${changed}`);
  }
  for (const changed of changes(beforeRest, snapshot(volume, inOut))) {
    problems.push(`volume outside the destination changed: ${changed}`);
  }
  const left = NodeFS.readdirSync(volume).filter((name) => name.startsWith(".alloco-"));
  if (left.length > 0) problems.push(`left behind: ${left.join(", ")}`);
  const after = snapshot(out);
  if (status !== "ok") {
    for (const changed of changes(beforeOut, after)) problems.push(`refused, yet ${changed}`);
    return { status, ms, problems } satisfies Outcome;
  }
  for (const [rel, value] of after) {
    const [kind = "", modeText = "0"] = value.split(":");
    const mode = Number.parseInt(modeText, 8);
    if (kind === "f" && (mode & 0o6000) !== 0) problems.push(`setuid or setgid file ${rel}`);
    if (kind === "d" && (mode & 0o700) !== 0o700)
      problems.push(`directory ${rel} locks its owner out`);
  }
  const footprint = fields["footprint"];
  if (!merge && typeof footprint === "object" && footprint !== null && "inodes" in footprint) {
    const landed = inodesBelow(out);
    if (footprint.inodes !== landed)
      problems.push(`footprint ${String(footprint.inodes)} inodes, landed ${landed}`);
  }
  return { status, ms, problems } satisfies Outcome;
};

interface Listed {
  readonly name: string;
  readonly kind: string;
  readonly link: string;
}

/** What `path` holds, as far as it reads: never fails, so hostile archives list what they can. */
const listing = async (path: string): Promise<ReadonlyArray<Listed>> => {
  const found: Array<Listed> = [];
  const take = (entry: Listed) => {
    found.push({ name: entry.name, kind: entry.kind, link: entry.link });
    return Promise.resolve();
  };
  const fd = NodeFS.openSync(path, "r");
  try {
    const head = Buffer.alloc(8);
    const format = sniff(head.subarray(0, NodeFS.readSync(fd, head, 0, head.length, 0)));
    const reading =
      format === "zip"
        ? readZip(fd, take)
        : readTar(decompressed(readFrom(fd), format), take, {
            maxTrailingBytes: MAX_TRAILING_BYTES,
          });
    await reading.catch(() => undefined);
  } finally {
    NodeFS.closeSync(fd);
  }
  return found;
};

/** A path a managed file could have: relative, no `.` or `..`, nothing empty. */
const managedPath = (name: string) =>
  name !== "" &&
  !name.includes("\0") &&
  name.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/**
 * Up to three managed paths aimed at what `entries` holds: an entry itself, where a hard link's data
 * came from, a directory above one, a path below a file, or a name the archive never mentions.
 */
const managedFor = (rng: Rng, entries: ReadonlyArray<Listed>) => {
  const names = entries.map((entry) => entry.name).filter(managedPath);
  const files = entries.filter((entry) => entry.kind !== "directory").map((entry) => entry.name);
  const pick = (from: ReadonlyArray<string>) =>
    from.length === 0 ? undefined : from[rng.int(from.length)];
  const links = new Map(
    entries.filter((entry) => entry.kind === "hard link").map((entry) => [entry.name, entry.link]),
  );
  /** The name a hard-link chain's data first came under. */
  const origin = (name: string, hops = 0): string => {
    const next = links.get(name);
    return next === undefined || hops > links.size ? name : origin(next, hops + 1);
  };
  const targets = [...links.values()].map((link) => origin(link));
  const aims = [
    () => pick(names),
    () => pick(targets),
    () => {
      const below = pick(names.filter((name) => name.includes("/")));
      return below?.slice(0, below.lastIndexOf("/"));
    },
    () => {
      const file = pick(files.filter(managedPath));
      return file === undefined ? undefined : `${file}/x`;
    },
    () => "never/mentioned.txt",
  ];
  const chosen = new Set<string>();
  for (let n = rng.int(4); n > 0; n -= 1) {
    const aimed = aims[rng.int(aims.length)]?.();
    if (aimed !== undefined && managedPath(aimed)) chosen.add(aimed);
  }
  return [...chosen];
};

/**
 * One upload restored into a volume holding a file, a symlink out of it and a managed file, the
 * archive beside it, with managed paths drawn from what the archive holds. Nothing outside the
 * volume ever changes; a refusal changes nothing in it either, and says so; a restore lands no
 * managed path, no setuid or setgid file, and no directory its owner cannot enter.
 */
export const runRestoreCase = async (work: string, seed: number, data: Buffer) => {
  removeTree(work);
  const outside = NodePath.join(work, "outside");
  const volume = NodePath.join(work, "v");
  const archive = NodePath.join(work, "in.archive");
  NodeFS.mkdirSync(NodePath.join(outside, "sd"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(outside, "s"), "secret");
  NodeFS.mkdirSync(NodePath.join(volume, "keep"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(volume, "keep/file"), "kept");
  NodeFS.symlinkSync("../outside", NodePath.join(volume, "link-out"));
  NodeFS.mkdirSync(NodePath.join(volume, "config"));
  NodeFS.writeFileSync(NodePath.join(volume, "config/motd.txt"), "managed");
  NodeFS.writeFileSync(archive, data);
  const exclude = managedFor(new Rng(seed ^ 0xc0ffee), await listing(archive));
  const beforeOutside = snapshot(outside);
  const beforeVolume = snapshot(volume);
  // `syncfs` also writes out what everything else left on the disk, so a case is not charged for it.
  let flushing = 0;
  const syncfs = (fd: number) => {
    const began = performance.now();
    try {
      return RESTORE_TOOLS.syncfs(fd);
    } finally {
      flushing += performance.now() - began;
    }
  };
  const started = performance.now();
  let fields: Readonly<Record<string, unknown>>;
  let unchanged = true;
  try {
    const room = { bytes: 64 * 1024 * 1024, inodes: 10_000, blockBytes: 4096 };
    const job = {
      volume,
      archive,
      source: "upload" as const,
      sha256: "",
      room,
      shared: null,
      exclude,
    };
    fields = { ...(await restore(job, { ...RESTORE_TOOLS, setfacl: "", syncfs })), status: "ok" };
  } catch (error) {
    unchanged = error instanceof Stopped && !error.mutated;
    [fields] = verdictOf(error);
  }
  const ms = performance.now() - started - flushing;
  const status = String(fields["status"]);
  const problems: Array<string> = [];
  for (const changed of changes(beforeOutside, snapshot(outside))) {
    problems.push(`outside changed: ${changed}`);
  }
  if (status !== "ok") {
    // Nothing here can fail once the archive is checked, so every failure changed nothing.
    if (!unchanged)
      problems.push(`${status} after changing the volume: ${String(fields["detail"])}`);
    for (const changed of changes(beforeVolume, snapshot(volume))) {
      problems.push(`refused, yet ${changed}`);
    }
    return { status, ms, problems } satisfies Outcome;
  }
  for (const path of exclude) {
    if (NodeFS.existsSync(NodePath.join(volume, path))) problems.push(`landed managed ${path}`);
  }
  for (const [rel, value] of snapshot(volume)) {
    const [kind = "", modeText = "0"] = value.split(":");
    const mode = Number.parseInt(modeText, 8);
    if (kind === "f" && (mode & 0o6000) !== 0) problems.push(`setuid or setgid file ${rel}`);
    if (kind === "d" && (mode & 0o700) !== 0o700)
      problems.push(`directory ${rel} locks its owner out`);
  }
  return { status, ms, problems } satisfies Outcome;
};

export const runRace = async (work: string, mode: "compress" | "extract", archive: Buffer) => {
  const { compress } = await import("./Compress.ts");
  removeTree(work);
  const secret = `OUTSIDE-SECRET-${"Z".repeat(64)}`;
  const outside = NodePath.join(work, "outside");
  const volume = NodePath.join(work, "v");
  NodeFS.mkdirSync(NodePath.join(outside, "deeper"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(outside, "secret"), secret);
  NodeFS.writeFileSync(NodePath.join(outside, "deeper/secret2"), secret);
  NodeFS.mkdirSync(NodePath.join(volume, "world/sub/deeper"), { recursive: true });
  for (let f = 0; f < 50; f += 1) {
    NodeFS.writeFileSync(NodePath.join(volume, `world/sub/f${f}`), "inside");
  }
  NodeFS.writeFileSync(NodePath.join(volume, "world/sub/deeper/x"), "inside");
  NodeFS.writeFileSync(NodePath.join(volume, "a.tar"), archive);
  const beforeOutside = snapshot(outside);
  const swapper = NodeChildProcess.spawn(process.execPath, [
    "-e",
    `const fs = require("fs"); const [d, o] = process.argv.slice(1);
     process.stdout.write("ready\\n");
     for (;;) {
       try { fs.renameSync(d + "/sub", d + "/sub.real"); } catch {}
       try { fs.symlinkSync(o, d + "/sub"); } catch {}
       try { fs.unlinkSync(d + "/sub"); } catch {}
       try { fs.renameSync(d + "/sub.real", d + "/sub"); } catch {}
     }`,
    NodePath.join(volume, "world"),
    outside,
  ]);
  await new Promise((resolve) => swapper.stdout.once("data", resolve));
  let status = "ok";
  try {
    if (mode === "compress") {
      await compress(
        {
          exclude: [],
          replace: true,
          volume,
          sources: ["world"],
          archive: "w.tar",
          format: "tar",
          maxBytes: null,
        },
        TEST_KEY,
      );
    } else {
      const job = { volume, archive: "a.tar", into: "world", room: null, shared: false };
      await extract({ exclude: [], replace: true, ...job, staging: STAGING }, TEST_KEY);
    }
  } catch (error) {
    status = String(verdictOf(error)[0]["status"]);
  }
  swapper.kill("SIGKILL");
  await new Promise((resolve) => swapper.once("exit", resolve));
  const problems: Array<string> = [];
  for (const changed of changes(beforeOutside, snapshot(outside))) {
    problems.push(`outside changed: ${changed}`);
  }
  const packed = NodePath.join(volume, "w.tar");
  if (NodeFS.existsSync(packed) && NodeFS.readFileSync(packed).includes(secret)) {
    problems.push("the archive holds what is outside");
  }
  const left = NodeFS.readdirSync(volume).filter((name) => name.startsWith(".alloco-"));
  if (left.length > 0) problems.push(`left behind: ${left.join(", ")}`);
  return { status, problems };
};

const TREE_NAMES: ReadonlyArray<string | Buffer> = [
  "plain",
  "level.dat",
  "Foo\\config.yml",
  "back\\",
  "C:drive",
  "c:",
  "dots.",
  "space ",
  " lead",
  "new\nline",
  "tab\there",
  "café",
  "café",
  "Case",
  "case",
  "\u{1F4E6}",
  "x".repeat(255),
  "a:b",
  "-dash",
  "#hash",
  Buffer.from([0x62, 0xff, 0x61, 0x64]),
];

interface RoundTripTree {
  readonly format: "zip" | "tar" | "tar.gz" | "tar.xz" | "tar.zst";
  readonly names: ReadonlyArray<Buffer>;
  readonly unpackable: boolean;
}

const isUtf8 = (raw: Buffer) => Buffer.from(raw.toString()).equals(raw);

const roundTripTree = (seed: number, source: string): RoundTripTree => {
  // Hash seed before xorshift32 so consecutive seeds spread across all formats.
  const rng = new Rng(Math.imul(seed, 0x9e37_79b1) ^ 0x85eb_ca6b);
  for (let warm = 0; warm < 8; warm += 1) rng.next();
  const format = rng.pick(["zip", "tar", "tar.gz", "tar.xz", "tar.zst"] as const);
  const names: Array<Buffer> = [];
  const files: Array<Buffer> = [];
  let unpackable = false;
  const at = (rel: Buffer) => Buffer.concat([Buffer.from(`${source}/`), rel]);
  const make = (rel: Buffer, depth: number, index: number) => {
    const full = at(rel);
    const kind = rng.int(depth < 3 ? 6 : 5);
    if (kind === 5) {
      NodeFS.mkdirSync(full);
      return true;
    }
    if (kind === 4 && files.length > 0) {
      NodeFS.linkSync(at(rng.pick(files)), full);
    } else if (kind === 3) {
      const target = bytes(rng.pick([...TREE_NAMES, "/etc/passwd", "../up"]));
      NodeFS.symlinkSync(target, full);
      unpackable ||= !isUtf8(target);
    } else if (kind === 2 && isUtf8(full)) {
      NodeChildProcess.execFileSync("mkfifo", [full.toString()]);
    } else {
      NodeFS.writeFileSync(full, rng.chance(0.2) ? "" : `contents ${seed} ${index} ${depth}`);
      files.push(rel);
    }
    return false;
  };
  const fill = (dir: Buffer, depth: number) => {
    const count = 1 + rng.int(5);
    for (let i = 0; i < count; i += 1) {
      const name = bytes(rng.pick(TREE_NAMES));
      const rel = dir.length === 0 ? name : Buffer.concat([dir, Buffer.from("/"), name]);
      if (NodeFS.lstatSync(at(rel), { throwIfNoEntry: false }) !== undefined) continue;
      unpackable ||= !isUtf8(name) || (format === "zip" && name.includes("\\"));
      names.push(rel);
      if (make(rel, depth, i)) fill(rel, depth + 1);
    }
  };
  NodeFS.mkdirSync(source, { recursive: true });
  fill(Buffer.alloc(0), 0);
  return { format, names, unpackable };
};

const describeRoundTrip = (root: string): ReadonlyMap<string, string> => {
  const found = new Map<string, string>();
  const walk = (dir: Buffer, rel: string) => {
    for (const raw of NodeFS.readdirSync(dir, { encoding: "buffer" })) {
      const child = `${rel}/${raw.toString("hex")}`;
      const path = Buffer.concat([dir, Buffer.from("/"), raw]);
      const stat = NodeFS.lstatSync(path);
      if (stat.isSymbolicLink())
        found.set(child, `l ${NodeFS.readlinkSync(path, "buffer").toString("hex")}`);
      else if (stat.isFIFO()) found.set(child, "p");
      else if (stat.isDirectory()) {
        found.set(child, "d");
        walk(path, child);
      } else found.set(child, `f ${NodeFS.readFileSync(path).toString("hex")}`);
    }
  };
  walk(Buffer.from(root), "");
  return found;
};

export const runRoundTrip = async (work: string, seed: number) => {
  const { compress } = await import("./Compress.ts");
  removeTree(work);
  const volume = NodePath.join(work, "v");
  const made = roundTripTree(seed, NodePath.join(volume, "src"));
  const archive = `src.${made.format}`;
  const problems: Array<string> = [];
  try {
    await compress(
      {
        exclude: [],
        replace: true,
        volume,
        sources: ["src"],
        archive,
        format: made.format,
        maxBytes: null,
      },
      TEST_KEY,
    );
  } catch (error) {
    const [fields] = verdictOf(error);
    const detail = fields.status === "stopped" ? "" : String(fields.detail);
    if (fields.status !== "refused") problems.push(`${fields.status}: ${detail}`);
    else if (!made.unpackable) problems.push(`refused a tree it carries: ${detail}`);
    else if (!made.names.some((name) => detail.startsWith(`${printable(name)}: `))) {
      problems.push(`refused without naming the entry: ${detail}`);
    }
    return { status: fields.status, format: made.format, problems };
  }
  if (made.unpackable) problems.push("packed a tree it cannot carry as it is");
  NodeFS.mkdirSync(NodePath.join(volume, "out"));
  try {
    await extract(
      {
        exclude: [],
        replace: true,
        volume,
        archive,
        into: "out",
        staging: STAGING,
        room: null,
        shared: false,
      },
      TEST_KEY,
    );
  } catch (error) {
    const [fields] = verdictOf(error);
    const detail = fields.status === "stopped" ? "" : String(fields.detail);
    problems.push(`its own archive was refused: ${detail}`);
    return { status: "unread", format: made.format, problems };
  }
  const packed = describeRoundTrip(NodePath.join(volume, "src"));
  const landed = describeRoundTrip(NodePath.join(volume, "out/src"));
  for (const [rel, value] of packed) {
    const back = landed.get(rel);
    if (back !== value) problems.push(`${rel}: ${value} came back as ${back ?? "(gone)"}`);
  }
  for (const [rel, value] of landed) {
    if (!packed.has(rel)) problems.push(`${rel}: (new) ${value}`);
  }
  return { status: "ok", format: made.format, problems };
};
