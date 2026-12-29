import { assert, describe, it } from "@effect/vitest";
import type * as TarStream from "tar-stream";

import { Checker, clean, type Entry, type Policy } from "./ArchiveChecker.ts";
import { inReserved } from "./Leftovers.ts";
import { fromTar } from "./Tar.ts";
import { DiskFull } from "./WorkerRefusals.ts";

const entry = (name: string, kind: Entry["kind"] = "regular file", link = ""): Entry => ({
  name,
  kind,
  mode: 0o644,
  uid: 0,
  gid: 0,
  size: kind === "regular file" ? 1 : 0,
  link,
  mtime: undefined,
});

const check = (policy: Partial<Policy>, ...entries: ReadonlyArray<Entry>) => {
  const checker = new Checker({ base: "/v", ...policy });
  return entries.map((each) => checker.add(each));
};

const managed = { managed: ["config/motd.txt", "secret"] };

describe("Checker", () => {
  it("cleans a name as tar does", () => {
    assert.deepStrictEqual(["./a/./b//c", ".", "./", "a/"].map(clean), ["a/b/c", "", "", "a"]);
  });

  it.each([
    ["/etc/passwd", "absolute"],
    ["a/../../b", '".."'],
    ["a\0b", "NUL"],
    ["x".repeat(256), "longer than 255 bytes"],
    [`${"d/".repeat(128)}f`, "128 folders deep"],
    ["caf\uFFFD", "not UTF-8"],
  ])("refuses the name %j", (name, reason) => {
    assert.throws(() => clean(name), reason);
  });

  it.each<readonly [string, Partial<Policy>, ReadonlyArray<Entry>, string]>([
    ["a path twice", {}, [entry("a"), entry("a")], "twice"],
    ["an entry below a file", {}, [entry("a"), entry("a/b")], "a is not a folder"],
    ["an entry through a symlink", {}, [entry("a", "symlink", "b"), entry("a/x")], "not a folder"],
    ["a file over an implied folder", {}, [entry("a/b"), entry("a")], "twice"],
    ["a root that is no folder", {}, [entry("", "symlink", "/etc")], "only a folder"],
    ["a path past PATH_MAX", {}, [entry(`${`${"d".repeat(200)}/`.repeat(21)}f`)], "too long"],
    ["a hard link to nothing", {}, [entry("h", "hard link", "nope")], "no earlier"],
    [
      "a hard link to a symlink",
      {},
      [entry("s", "symlink", "x"), entry("h", "hard link", "s")],
      "no earlier",
    ],
    ["an empty symlink", {}, [entry("s", "symlink")], "target"],
    ["a symlink with a NUL", {}, [entry("s", "symlink", "a\0b")], "target"],
    ["a symlink past PATH_MAX", {}, [entry("s", "symlink", "a/".repeat(2050))], "target"],
    ["too many entries", { maxEntries: 2 }, [entry("a"), entry("b"), entry("c")], "more than 2"],
    ["too many folders above one", { maxEntries: 2 }, [entry("a/b/c")], "more than 2"],
    ["alloco's own names", { reserved: inReserved }, [entry(".alloco-x/f")], "reserved"],
    ["a folder at a managed file", managed, [entry("secret", "directory")], "manages a file there"],
    ["a file where its folder goes", managed, [entry("config")], "a file inside it"],
    ["a symlink there", managed, [entry("config", "symlink", "/etc")], "a file inside it"],
    ["an entry below it", managed, [entry("config/motd.txt/x")], "is not a folder"],
    ["an entry below it, after it", managed, [entry("secret"), entry("secret/x")], "not a folder"],
  ])("refuses %s", (_name, policy, entries, reason) => {
    assert.throws(() => check(policy, ...entries), reason);
  });

  it("takes alloco's names below the top, and symlinks to anywhere as data", () => {
    const entries = [
      entry("d/.alloco-extract-op"),
      entry("python", "symlink", "/usr/bin/python3"),
      entry("up", "symlink", "../../x"),
      entry("pipe", "FIFO"),
      entry("d", "directory"),
    ];
    assert.deepStrictEqual(check({ reserved: inReserved }, ...entries), entries);
  });

  it("lands no managed entry nor a hard link to its data, and relinks to data that lands", () => {
    const [motd, one, two, data, secret, alias] = check(
      managed,
      entry("config/motd.txt"),
      entry("one", "hard link", "config/motd.txt"),
      entry("two", "hard link", "one"),
      entry("data"),
      entry("secret", "hard link", "data"),
      entry("alias", "hard link", "secret"),
    );
    assert.deepStrictEqual([motd, one, two, secret], [undefined, undefined, undefined, undefined]);
    assert.deepStrictEqual([data?.name, alias?.link], ["data", "data"]);
  });

  it("stops at the room, in whole blocks and with the folders it implies", () => {
    const within = (bytes: number, inodes: number | null) => () =>
      check(
        { room: { bytes, inodes, blockBytes: 4096 } },
        { ...entry("d/a"), size: 4097 },
        entry("d/b", "hard link", "d/a"),
      );
    within(3 * 4096, 2)();
    assert.throws(within(3 * 4096 - 1, 2), DiskFull);
    assert.throws(within(3 * 4096, 1), DiskFull);
  });
});

describe("fromTar", () => {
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
    ["a device", { type: "character-device" }, "character-device"],
    ["a sparse file", { pax: { "GNU.sparse.size": "1" } }, "sparse"],
    ["a negative owner", { uid: -1 }, "owner"],
    ["the uid that means unchanged", { pax: { uid: "4294967295" } }, "owner"],
    ["a gid past 32 bits", { pax: { gid: "4294967296" } }, "owner"],
    ["a folder with data", { type: "directory", size: 8 }, "size"],
    ["a hard link upward", { type: "link", linkname: "../x" }, '".."'],
  ] as const)("refuses %s", (_name, extra, reason) => {
    assert.throws(() => fromTar(header(extra)), reason);
  });

  it("takes PAX owners over the header's and keeps only the mode bits", () => {
    const found = fromTar(
      header({ uid: 7, pax: { uid: "3000000", gid: "4000000" }, mode: 0o104755 }),
    );
    assert.deepInclude(found, { uid: 3_000_000, gid: 4_000_000, mode: 0o4755 });
  });
});
