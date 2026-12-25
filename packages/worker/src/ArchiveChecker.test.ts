import { assert, describe, it } from "@effect/vitest";
import type * as TarStream from "tar-stream";

import { Checker, clean, type Entry, fromTar, MAX_DEPTH, type Policy } from "./ArchiveChecker.ts";
import { isReserved } from "./Leftovers.ts";
import { DiskFull, Refused } from "./WorkerRefusals.ts";

const entry = (
  name: string,
  kind: Entry["kind"] = "regular file",
  extra: Partial<Entry> = {},
): Entry => ({
  name,
  kind,
  mode: 0o644,
  uid: 1000,
  gid: 1000,
  size: 0,
  link: "",
  mtime: undefined,
  ...extra,
});

/** Why `policy` refuses `entries`, or `""` if it takes them. */
const refusalOf = (policy: Policy, ...entries: ReadonlyArray<Entry>) => {
  const found = check(policy, ...entries);
  return typeof found === "string" ? found : "";
};

/** What `policy` makes of `entries`: their footprint, or the refusal's detail. */
const check = (policy: Policy, ...entries: ReadonlyArray<Entry>) => {
  const checker = new Checker(policy);
  try {
    for (const each of entries) checker.add(each);
    return checker.finish();
  } catch (error) {
    if (error instanceof Refused || error instanceof DiskFull) return error.detail;
    throw error;
  }
};

const base: Policy = { base: "/v" };

describe("Check", () => {
  it.each([
    ["./a/./b//c", "a/b/c"],
    [".", ""],
    ["./", ""],
    ["a/", "a"],
  ])("cleans %j as tar's extraction does", (name, cleaned) => {
    assert.strictEqual(clean(name), cleaned);
  });

  it.each([
    ["/etc/passwd", "absolute paths are refused"],
    ["a/../../b", '".." is refused'],
    ["a\0b", "NUL"],
    [`${"x".repeat(256)}`, "longer than 255 bytes"],
  ])("refuses the name %j", (name, reason) => {
    const cleaned = clean(name);
    assert.instanceOf(cleaned, Refused);
    assert.include(typeof cleaned === "string" ? cleaned : cleaned.detail, reason);
  });

  it.each([
    ["twice", [entry("a"), entry("a")], "the path appears twice"],
    ["below a file", [entry("a"), entry("a/b")], "the path goes through a regular file"],
    [
      "through a symlink",
      [entry("a", "symlink", { link: "b" }), entry("a/x")],
      "goes through a symlink",
    ],
    [
      "a file over an implicit directory",
      [entry("a/b"), entry("a")],
      "an earlier entry lies below it",
    ],
    [
      "a non-directory root",
      [entry("", "symlink", { link: "/etc" })],
      "only a directory may name the root",
    ],
    ["past PATH_MAX", [entry(`${`${"d".repeat(200)}/`.repeat(21)}f`)], "longer than 4095 bytes"],
    [
      "a hard link to nothing",
      [entry("h", "hard link", { link: "nope" })],
      "no earlier regular file",
    ],
    [
      "a hard link to a symlink",
      [entry("s", "symlink", { link: "x" }), entry("h", "hard link", { link: "s" })],
      "no earlier regular file",
    ],
    ["an empty symlink", [entry("s", "symlink")], "no target"],
    ["a symlink with a NUL", [entry("s", "symlink", { link: "a\0b" })], "NUL"],
    [
      "a symlink past PATH_MAX",
      [entry("s", "symlink", { link: "a/".repeat(2050) })],
      "longer than 4095",
    ],
  ])("refuses %s", (_name, entries, reason) => {
    assert.include(refusalOf(base, ...entries), reason);
  });

  it("lets hard links name earlier files, chains included, as one inode", () => {
    const footprint = check(
      base,
      entry("f", "regular file", { size: 1 }),
      entry("h1", "hard link", { link: "f" }),
      entry("h2", "hard link", { link: "h1" }),
    );
    assert.deepStrictEqual(footprint, { entries: 3, bytes: 4096, inodes: 1, contents: 1 });
  });

  it("keeps every symlink target as data, absolute and upward ones included, and lands FIFOs", () => {
    const footprint = check(
      base,
      entry("d/f"),
      entry("d/s", "symlink", { link: "../../x" }),
      entry("python", "symlink", { link: "/usr/local/bin/python3" }),
      entry("a", "symlink", { link: "b/x" }),
      entry("b", "symlink", { link: "a/x" }),
      entry("p", "FIFO"),
    );
    assert.deepInclude(footprint, { entries: 6 });
  });

  it(`refuses a path more than ${MAX_DEPTH} directories deep, and takes one exactly that deep`, () => {
    const deepest = Array.from({ length: MAX_DEPTH }, () => "d").join("/");
    assert.deepInclude(check(base, entry(deepest)), { entries: 1 });
    assert.include(
      refusalOf(base, entry(`${deepest}/f`)),
      `more than ${MAX_DEPTH} directories deep`,
    );
    assert.include(
      refusalOf(base, entry(`${deepest}/f`, "directory")),
      `more than ${MAX_DEPTH} directories deep`,
    );
  });

  it("charges whole blocks and real inodes, and stops at the room", () => {
    const footprint = check(
      { ...base, room: { bytes: 1 << 30, inodes: null, blockBytes: 1024 } },
      entry("a/b/c", "regular file", { size: 1025 }),
      entry("a/long", "symlink", { link: "x".repeat(60) }),
      entry("a/short", "symlink", { link: "x" }),
      entry("a/b", "directory"),
    );
    assert.deepStrictEqual(footprint, { entries: 4, bytes: 1024 * 5, inodes: 5, contents: 1025 });
    const room = { bytes: 4096, inodes: 1, blockBytes: 4096 };
    assert.include(
      refusalOf({ ...base, room }, entry("a", "regular file", { size: 4097 })),
      "more than the 4096 bytes",
    );
    assert.include(
      refusalOf({ ...base, room }, entry("a"), entry("b")),
      "more than the 1 there is room for",
    );
  });

  it("bounds what it remembers, implicit parents included", () => {
    assert.include(refusalOf({ ...base, maxNodes: 2 }, entry("a/b/c")), "more than 2 paths");
  });

  it("refuses alloco's own names at the top, and only there", () => {
    const reserved = { ...base, reserved: isReserved };
    for (const name of [
      ".alloco-extract-op/x",
      ".alloco-extract-op.journal",
      ".alloco-pack-1.tmp",
      ".alloco-flat-1",
      ".alloco-notes",
    ]) {
      assert.include(refusalOf(reserved, entry(name)), "reserved for alloco", name);
    }
    assert.deepInclude(check(reserved, entry("d/.alloco-extract-op")), { entries: 1 });
    assert.deepInclude(check(reserved, entry("alloco-notes")), { entries: 1 });
  });

  const managed: Policy = { ...base, managed: ["config/motd.txt", "secret"] };
  const THERE = "alloco manages a file there";
  const INSIDE = "alloco manages a file inside it";
  const BELOW = "a file alloco manages";

  it.each([
    ["a directory at a managed file", [entry("config/motd.txt", "directory")], THERE],
    ["a directory at a top-level managed file", [entry("secret", "directory")], THERE],
    ["a file where its folder goes", [entry("config")], INSIDE],
    ["a symlink where its folder goes", [entry("config", "symlink", { link: "/etc" })], INSIDE],
    ["an entry below it, its folder implied", [entry("config/motd.txt/inner")], BELOW],
    ["an entry deep below it", [entry("secret/a/b", "directory")], BELOW],
    [
      "an entry below it after the file itself",
      [entry("config/motd.txt"), entry("config/motd.txt/inner")],
      BELOW,
    ],
    [
      "an entry below it before the file itself",
      [entry("config/motd.txt/inner"), entry("config/motd.txt")],
      BELOW,
    ],
    ["a file at its folder after an entry in it", [entry("config/other"), entry("config")], INSIDE],
    [
      "a file at its folder before an entry in it",
      [entry("config"), entry("config/other")],
      INSIDE,
    ],
  ] as const)("refuses %s, from the archive alone", (_name, entries, reason) => {
    assert.include(refusalOf(managed, ...entries), reason);
  });

  it("takes anything but a directory at a managed path, and folders leading to one", () => {
    for (const kind of ["regular file", "symlink", "FIFO"] as const) {
      const at = kind === "symlink" ? { link: "x" } : {};
      assert.deepInclude(check(managed, entry("config/motd.txt", kind, at)), { entries: 1 });
    }
    assert.deepInclude(
      check(
        managed,
        entry("config", "directory"),
        entry("config/motd.txt"),
        entry("config/motd.txt.bak"),
        entry("secrets/x"),
      ),
      { entries: 4 },
    );
  });

  it("lands no managed entry nor any hard link to its data, and relinks to data that lands", () => {
    const checker = new Checker(managed);
    const landing = (name: string, kind: Entry["kind"] = "hard link", link = "") =>
      checker.add(entry(name, kind, { link }));
    assert.isUndefined(landing("config/motd.txt", "regular file"));
    assert.isUndefined(landing("one", "hard link", "config/motd.txt"));
    assert.isUndefined(landing("two", "hard link", "one"));
    assert.deepInclude(landing("data", "regular file"), { name: "data" });
    assert.isUndefined(landing("secret", "hard link", "data"));
    assert.deepInclude(landing("alias", "hard link", "secret"), { name: "alias", link: "data" });
  });

  const header = (extra: Partial<TarStream.Header>): TarStream.Header => ({
    name: "x",
    size: 0,
    mode: 0o644,
    mtime: new Date(0),
    type: "file",
    linkname: "",
    uid: 0,
    gid: 0,
    uname: "",
    gname: "",
    devmajor: 0,
    devminor: 0,
    ...extra,
  });

  it.each([
    ["a character device", { type: "character-device" }, "character devices"],
    ["a block device", { type: "block-device" }, "block devices"],
    ["a sparse file", { pax: { "GNU.sparse.size": "1" } }, "sparse"],
    ["a negative owner", { uid: -1 }, "owner"],
    ["a 32-bit sentinel uid", { pax: { uid: "4294967295" } }, "owner"],
    ["an out-of-range gid", { pax: { gid: "4294967296" } }, "owner"],
    ["a directory with data", { type: "directory", name: "d/", size: 8 }, "may not hold data"],
    ["a symlink with data", { type: "symlink", linkname: "a", size: 8 }, "may not hold data"],
    ["a hard link with data", { type: "link", linkname: "a", size: 8 }, "may not hold data"],
    ["a FIFO with data", { type: "fifo", size: 8 }, "may not hold data"],
    ["a hard link to the root", { type: "link", linkname: "./" }, "may not name the root"],
    ["a hard link upward", { type: "link", linkname: "../x" }, '".."'],
  ] as const)("refuses %s from a tar", (_name, extra, reason) => {
    const found = fromTar(header(extra));
    assert.instanceOf(found, Refused);
    assert.include(found instanceof Refused ? found.detail : "", reason);
  });

  it("takes PAX owners over the header's and keeps only the mode bits", () => {
    const found = fromTar(
      header({ uid: 7, pax: { uid: "3000000", gid: "4000000" }, mode: 0o104755 }),
    );
    assert.deepInclude(found, { uid: 3_000_000, gid: 4_000_000, mode: 0o4755 });
  });
});
