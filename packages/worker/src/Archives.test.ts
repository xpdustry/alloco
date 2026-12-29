/** What Files does with archives: extract, compress, and both in turn. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeZlib from "node:zlib";

import { assert, describe, it } from "@effect/vitest";

import { compress } from "./Compress.ts";
import { extract } from "./Extract.ts";
import { Root } from "./SafeDirectoryTree.ts";
import {
  compressedAs,
  failureOf,
  type Member,
  modeOf,
  put,
  scratch,
  tarOf,
  tree,
  zipOf,
} from "./TestTrees.ts";
import { COMPRESS_FORMATS, type CompressJob, type ExtractJob } from "./WorkerJobs.ts";
import { DiskFull, Refused } from "./WorkerRefusals.ts";

/** A mode refuses the volume's owner, never root. */
const UNPRIVILEGED = { tags: ["unprivileged"] };

const STAGING = ".alloco-extract-op";

const volumeWith = (files: Readonly<Record<string, string | Uint8Array>> = {}) => {
  const root = NodePath.join(scratch(), "v");
  NodeFS.mkdirSync(root);
  for (const [name, contents] of Object.entries(files)) put(root, name, contents);
  return root;
};

const extractIn = (volume: string, extra: Partial<ExtractJob> = {}) =>
  extract({
    volume,
    archive: "a",
    into: "",
    staging: STAGING,
    room: null,
    shared: false,
    exclude: [],
    replace: true,
    ...extra,
  });

/** How an extraction ends when someone takes the name `two` once `one` has landed. */
const whenTwoIsTaken = async (root: string, moving: (from: string) => void = () => {}) => {
  // oxlint-disable-next-line typescript/unbound-method -- called back with its own receiver
  const rename = Root.prototype.rename;
  Root.prototype.rename = function (this: Root, from, to, taken) {
    if (to === "two") put(root, "two", "theirs");
    moving(from);
    rename.call(this, from, to, taken);
  };
  try {
    return await failureOf(() => extractIn(root));
  } finally {
    Root.prototype.rename = rename;
  }
};

const jobOf = (volume: string, format: CompressJob["format"], ...sources: Array<string>) => ({
  volume,
  sources,
  archive: "a",
  format,
  maxBytes: null,
  exclude: [],
  replace: false,
});

const members: ReadonlyArray<Member> = [
  { name: "pack/" },
  { name: "pack/café/résumé.txt", content: "é" },
  { name: "pack/link", type: "symlink", link: "café/résumé.txt" },
];

const patched = async (member: Member, change: (zip: Buffer) => void) => {
  const zip = await zipOf(member);
  change(zip);
  return zip;
};

const hostile: ReadonlyArray<readonly [string, () => Promise<Buffer>]> = [
  [
    "an entry through a symlink",
    () =>
      tarOf({ name: "d/up", type: "symlink", link: ".." }, { name: "d/up/written", content: "x" }),
  ],
  [
    "a hard link to a symlink, then overwritten",
    () =>
      tarOf(
        { name: "s", type: "symlink", link: "x" },
        { name: "h", type: "link", link: "s" },
        { name: "s", content: "ok" },
      ),
  ],
  ["a device", () => tarOf({ name: "null", type: "character-device" })],
  ["a root symlink", () => tarOf({ name: ".", type: "symlink", link: "/etc" })],
  ["dot-dot", () => tarOf({ name: "../x", content: "x" })],
  ["the staging's name", () => tarOf({ name: `${STAGING}/x`, content: "x" })],
  [
    "a zip slip",
    () =>
      // yazl refuses to write such a name.
      patched({ name: "xx/xx/evil", content: "x" }, (zip) => {
        for (let at = zip.indexOf("xx/xx/evil"); at !== -1; at = zip.indexOf("xx/xx/evil")) {
          zip.write("../../evil", at);
        }
      }),
  ],
  [
    "a zip's folder with data",
    () =>
      patched({ name: "d/" }, (zip) => {
        zip.writeUInt32LE(5, zip.indexOf(Buffer.from("504b0102", "hex")) + 24);
      }),
  ],
  [
    "a zip's symlink longer than it says",
    () =>
      patched({ name: "link", type: "symlink", link: "abcdef" }, (zip) => {
        zip.writeUInt32LE(3, zip.indexOf(Buffer.from("504b0102", "hex")) + 24);
      }),
  ],
  [
    "an xz that needs over 1 GiB of memory",
    async () => {
      const xz = compressedAs("xz", await tarOf({ name: "a", content: "a" }));
      // The block header follows the 12 bytes of the stream's: 12 bytes with LZMA2's dictionary
      // size in the fifth, which has no other use when so little is packed, then their CRC.
      xz.writeUInt8(37, 16);
      xz.writeUInt32LE(NodeZlib.crc32(xz.subarray(12, 20)), 20);
      return xz;
    },
  ],
  [
    "a zstd that needs 128 MiB of memory",
    async () => {
      const zstd = NodeZlib.zstdCompressSync(await tarOf({ name: "a", content: "a" }), {
        params: { [NodeZlib.constants.ZSTD_c_contentSizeFlag]: 0 },
      });
      // Without the content's size, the window's follows the magic number and the flags.
      zstd.writeUInt8((27 - 10) << 3, 5);
      return zstd;
    },
  ],
  [
    "a file over a folder",
    () => tarOf({ name: "new", content: "n" }, { name: "keep", content: "replaces a folder" }),
  ],
  ["what is no archive", () => Promise.resolve(Buffer.from("just text, nowhere near 512 bytes"))],
  ["an empty tar", () => Promise.resolve(Buffer.alloc(1024))],
  [
    "a name that is not UTF-8",
    async () => {
      const tar = await tarOf({ name: "caf?", content: "x" });
      tar.writeUInt8(0xe9, 3);
      tar.write(
        (
          tar.subarray(0, 148).reduce((a, b) => a + b, 256) +
          tar.subarray(156, 512).reduce((a, b) => a + b, 0)
        )
          .toString(8)
          .padStart(6, "0"),
        148,
      );
      return tar;
    },
  ],
  ...(["gz", "zst", "xz", "bz2"] as const).flatMap(
    (format): ReadonlyArray<readonly [string, () => Promise<Buffer>]> => [
      [
        `a truncated ${format}`,
        async () => compressedAs(format, await tarOf({ name: "a", content: "a" })).subarray(0, 30),
      ],
      [
        `garbage after a ${format}`,
        async () =>
          Buffer.concat([
            compressedAs(format, await tarOf({ name: "a", content: "a" })),
            Buffer.from("not part of the archive"),
          ]),
      ],
    ],
  ),
];

describe("Extract", () => {
  it.each([
    ["tar", () => tarOf(...members)],
    ["gz", async () => compressedAs("gz", await tarOf(...members))],
    ["xz", async () => compressedAs("xz", await tarOf(...members))],
    ["zst", async () => compressedAs("zst", await tarOf(...members))],
    ["bz2", async () => compressedAs("bz2", await tarOf(...members))],
    ["zip", () => zipOf(...members)],
  ] as const)("knows a %s by its contents", async (_format, make) => {
    const root = volumeWith({ a: await make() });
    NodeFS.mkdirSync(NodePath.join(root, "out"));
    await extractIn(root, { into: "out" });
    assert.deepStrictEqual(tree(NodePath.join(root, "out")), {
      pack: "/",
      "pack/café": "/",
      "pack/café/résumé.txt": "é",
      "pack/link": "-> café/résumé.txt",
    });
  });

  it.each(hostile)("refuses %s, leaving the volume as it was", async (_name, make) => {
    const root = volumeWith({ a: await make(), "keep/file": "kept" });
    const before = tree(root);
    assert.instanceOf(await failureOf(() => extractIn(root)), Refused);
    assert.deepStrictEqual(tree(root), before);
    assert.deepStrictEqual(NodeFS.readdirSync(NodePath.dirname(root)), ["v"]);
  });

  it("never reads a zip's symlink that no path can hold", async () => {
    const link = "a/".repeat(2048);
    const root = volumeWith({ a: await zipOf({ name: "link", type: "symlink", link }) });
    const failed = await failureOf(() => extractIn(root));
    assert.include(String(failed), "link: the size makes no sense");
  });

  it("replaces files, one with a folder too, and merges folders", async () => {
    const root = volumeWith({
      a: await tarOf(
        { name: "world/level.dat", content: "new" },
        { name: "was-file/inner", content: "new" },
        { name: "world/locked/", mode: 0 },
      ),
      "world/level.dat": "old",
      "world/kept": "kept",
      "was-file": "old",
      [`${STAGING}/interrupted`]: "from a job that was killed",
    });
    const conflict = await failureOf(() => extractIn(root, { replace: false }));
    assert.deepInclude(conflict instanceof Refused ? conflict.kind : {}, {
      exists: true,
      entries: 2,
    });
    assert.strictEqual(tree(root)["world/level.dat"], "old");
    await extractIn(root);
    const { a: _, ...rest } = tree(root);
    assert.deepStrictEqual(rest, {
      world: "/",
      "world/kept": "kept",
      "world/level.dat": "new",
      "world/locked": "/",
      "was-file": "/",
      "was-file/inner": "new",
    });
    assert.strictEqual(modeOf(NodePath.join(root, "world/locked")), 0o700, "its owner gets in");
  });

  it("puts back everything it replaced when a later move fails", async () => {
    const root = volumeWith({
      a: await tarOf({ name: "one", content: "new" }, { name: "two", content: "new" }),
      one: "old",
    });
    const before = tree(root);
    const failed = await whenTwoIsTaken(root);
    assert.isTrue(failed instanceof Refused && failed.kind.exists === true);
    assert.deepStrictEqual(tree(root), { ...before, two: "theirs" });
  });

  it("keeps a replaced file where a person finds it when it cannot be put back", async () => {
    const root = volumeWith({
      a: await tarOf({ name: "one", content: "new" }, { name: "two", content: "new" }),
      one: "old",
    });
    const failed = await whenTwoIsTaken(root, (from) => {
      if (from === "one") throw new Error("stuck");
    });
    assert.include(String(failed), "alloco-unrestored-op: one");
    assert.strictEqual(tree(root)["alloco-unrestored-op/one"], "old");
    await extractIn(root);
    assert.strictEqual(tree(root)["alloco-unrestored-op/one"], "old", "the next job leaves it");
  });

  it("stops at the room, leaving nothing behind", async () => {
    const root = volumeWith({ a: await tarOf({ name: "big", content: "x".repeat(20_000) }) });
    const room = { bytes: 16_384, inodes: null, blockBytes: 4096 };
    assert.instanceOf(await failureOf(() => extractIn(root, { room })), DiskFull);
    assert.deepStrictEqual(NodeFS.readdirSync(root), ["a"]);
  });

  it("refuses before it moves anything into a folder it cannot write", UNPRIVILEGED, async () => {
    const root = volumeWith({
      a: await tarOf({ name: "a-first", content: "x" }, { name: "locked/x", content: "x" }),
      "locked/kept": "kept",
    });
    NodeFS.chmodSync(NodePath.join(root, "locked"), 0o500);
    assert.instanceOf(await failureOf(() => extractIn(root)), Refused);
    assert.notProperty(tree(root), "a-first");
  });

  it("gives a shared volume's entries the group's modes", async () => {
    const root = volumeWith({
      a: await tarOf({ name: "d/", mode: 0o700 }, { name: "d/f", content: "f", mode: 0o600 }),
    });
    await extractIn(root, { shared: true });
    assert.strictEqual(modeOf(NodePath.join(root, "d")), 0o2770);
    assert.strictEqual(modeOf(NodePath.join(root, "d/f")), 0o660);
  });

  it("leaves alloco's files and names alone", async () => {
    const root = volumeWith({
      a: await tarOf({ name: "conf/motd", content: "theirs" }, { name: "conf/x", content: "x" }),
      "conf/motd": "managed",
    });
    await extractIn(root, { exclude: ["conf/motd"], replace: false });
    assert.deepInclude(tree(root), { "conf/motd": "managed", "conf/x": "x" });
    put(root, ".alloco-notes/x", "x");
    const inside = await failureOf(() => extractIn(root, { into: ".alloco-notes" }));
    assert.include(String(inside), "reserved for alloco");
    assert.instanceOf(await failureOf(() => extractIn(root, { staging: "conf" })), Error);
  });
});

describe("Compress", () => {
  it.each(COMPRESS_FORMATS)("lands again everything it packs as %s", async (format) => {
    const root = volumeWith({ "srv/world/level.dat": "level", "srv/world/empty.txt": "" });
    const at = (path: string) => NodePath.join(root, path);
    put(root, `srv/world/${"long-".repeat(30)}/${"é".repeat(60)}`, "x".repeat(3 * 1024 * 1024));
    put(root, "srv/world/\uFEFFnotes", "a name that starts with a byte order mark");
    NodeFS.linkSync(at("srv/world/level.dat"), at("srv/linked"));
    NodeFS.symlinkSync("../nowhere", at("srv/world/link"));
    NodeFS.mkdirSync(at("srv/world/empty"));
    NodeChildProcess.execFileSync("mkfifo", [at("srv/world/pipe")]);
    NodeFS.chmodSync(at("srv/world/level.dat"), 0o750);
    const stamp = new Date(Date.UTC(2021, 5, 6, 7, 8, 10));
    NodeFS.utimesSync(at("srv/world/level.dat"), stamp, stamp);
    put(root, "srv/world.old/x", "a sibling, not asked for");
    const told: Array<number> = [];
    await compress(jobOf(root, format, "srv/world", "srv/linked"), undefined, ({ done, total }) =>
      told.push(done / total),
    );
    assert.deepStrictEqual([told[0], told.at(-1)], [0, 1]);
    NodeFS.mkdirSync(at("out"));
    await extractIn(root, { into: "out" });
    const { linked, ...world } = tree(at("out"));
    assert.strictEqual(linked, "level");
    const { "world.old": _, "world.old/x": __, linked: ___, ...packed } = tree(at("srv"));
    assert.deepStrictEqual(world, packed);
    assert.strictEqual(modeOf(at("out/world/level.dat")), 0o750);
    assert.strictEqual(NodeFS.statSync(at("out/world/level.dat")).mtimeMs, stamp.getTime());
    // A zip has no hard links: each name there is a file of its own.
    const inodes = ["linked", "world/level.dat"].map(
      (path) => NodeFS.statSync(at(`out/${path}`)).ino,
    );
    assert.strictEqual(inodes[0] === inodes[1], format !== "zip");
    if (format === "zip") NodeChildProcess.execFileSync("unzip", ["-tq", at("a")]);
    else NodeChildProcess.execFileSync("tar", ["-tf", at("a")]);
  });

  it.each(COMPRESS_FORMATS)(
    "packs a file its owner may not read as %s, leaving its mode as it was",
    UNPRIVILEGED,
    async (format) => {
      const root = volumeWith({ "srv/none": "none", "srv/write-only": "write-only" });
      const modes = { none: 0, "write-only": 0o200 };
      for (const [name, mode] of Object.entries(modes)) {
        NodeFS.chmodSync(NodePath.join(root, "srv", name), mode);
      }
      await compress(jobOf(root, format, "srv"));
      NodeFS.mkdirSync(NodePath.join(root, "out"));
      await extractIn(root, { into: "out" });
      for (const [name, mode] of Object.entries(modes)) {
        const landed = NodePath.join(root, "out/srv", name);
        assert.deepStrictEqual(
          [modeOf(NodePath.join(root, "srv", name)), modeOf(landed)],
          [mode, mode],
        );
        NodeFS.chmodSync(landed, 0o600);
        assert.strictEqual(NodeFS.readFileSync(landed, "utf8"), name);
      }
    },
  );

  it("packs in place, without itself nor alloco's files, and within its room", async () => {
    const root = volumeWith({ "srv/data": "data", "srv/motd": "managed", "srv/a": "old" });
    const job = { ...jobOf(root, "tar", "srv"), archive: "srv/a", exclude: ["srv/motd"] };
    const taken = await failureOf(() => compress(job));
    assert.isTrue(taken instanceof Refused && taken.kind.exists === true);
    assert.instanceOf(
      await failureOf(() => compress({ ...job, replace: true, maxBytes: 10 })),
      DiskFull,
    );
    assert.strictEqual(tree(root)["srv/a"], "old");
    await compress({ ...job, replace: true });
    const listed = NodeChildProcess.execFileSync("tar", ["-tf", NodePath.join(root, "srv/a")]);
    assert.deepStrictEqual(listed.toString().trim().split("\n"), [
      "./srv/",
      "./srv/a",
      "./srv/data",
    ]);
    assert.deepStrictEqual(NodeFS.readdirSync(root), ["srv"]);
  });

  it("has the archive on the disk before it takes its name", async () => {
    const root = volumeWith({ f: "f" });
    const nodeFS = NodeProcess.getBuiltinModule("node:fs");
    const real = nodeFS.fsyncSync;
    const seen: Array<ReadonlyArray<string>> = [];
    const patch = (fsyncSync: typeof real) => {
      Object.assign(nodeFS, { fsyncSync });
      NodeModule.syncBuiltinESMExports();
    };
    patch((fd) => {
      seen.push(NodeFS.readdirSync(root).filter((name) => !name.startsWith(".alloco-")));
      real(fd);
    });
    try {
      await compress(jobOf(root, "tar", "f"));
    } finally {
      patch(real);
    }
    assert.deepStrictEqual(seen, [["f"]]);
  });

  it("keeps an archive that appears while it packs", async () => {
    const root = volumeWith({ f: "f" });
    const packing = failureOf(() => compress(jobOf(root, "tar", "f")));
    put(root, "a", "theirs");
    const failed = await packing;
    assert.isTrue(failed instanceof Refused && failed.kind.exists === true);
    assert.deepStrictEqual(tree(root), { a: "theirs", f: "f" });
  });

  it("refuses a symlink whose target is not UTF-8", async () => {
    const root = volumeWith({ "d/f": "f" });
    NodeFS.symlinkSync(Buffer.from("caf\xe9", "latin1"), NodePath.join(root, "d/link"));
    const failed = await failureOf(() => compress(jobOf(root, "tar", "d")));
    assert.include(String(failed), "d/link: the symlink's target is not UTF-8");
  });

  it.each<readonly [string, Partial<CompressJob>]>([
    ["a managed file", { sources: ["f"], exclude: ["f"] }],
    ["a path that leaves the volume", { sources: ["../x"] }],
    ["the volume itself", { sources: [""] }],
    ["a name no zip carries", { format: "zip", sources: ["back\\slash"] }],
    ["a name a zip reader takes for a drive", { format: "zip", sources: ["C:x"] }],
    ["an archive over a folder", { archive: "d", replace: true }],
    ["an archive under alloco's names", { archive: ".alloco-x" }],
  ])("refuses %s", async (_name, extra) => {
    const root = volumeWith({ f: "f", "back\\slash": "x", "C:x": "x", "d/x": "x" });
    const before = tree(root);
    const failed = await failureOf(() => compress({ ...jobOf(root, "tar", "f"), ...extra }));
    assert.instanceOf(failed, Refused);
    assert.deepStrictEqual(tree(root), before);
  });

  it.each(COMPRESS_FORMATS)(
    "leaves nothing of a %s it is stopped while writing, and keeps the one there",
    async (format) => {
      const root = volumeWith({ data: "", a: "theirs" });
      // Sparse, and long enough to pack that the signal always finds the worker at it.
      NodeFS.truncateSync(NodePath.join(root, "data"), 64 * 1024 ** 3);
      const job = { ...jobOf(root, format, "data"), replace: true, maxBytes: 8 * 1024 ** 3 };
      const main = NodePath.join(import.meta.dirname, "Main.ts");
      const args = [main, "compress", JSON.stringify(job)];
      const worker = NodeChildProcess.spawn(NodeProcess.execPath, args);
      let said = "";
      worker.stderr.on("data", (chunk: Buffer) => {
        said += chunk.toString();
        // It says how far it is once it listens.
        if (said.includes("alloco-progress ")) worker.kill("SIGTERM");
      });
      const code = await new Promise((resolve) => worker.once("close", resolve));
      assert.strictEqual(code, 1, said);
      assert.include(said, '"status":"stopped"');
      assert.deepStrictEqual(NodeFS.readdirSync(root).toSorted(), ["a", "data"]);
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(root, "a"), "utf8"), "theirs");
    },
  );
});
