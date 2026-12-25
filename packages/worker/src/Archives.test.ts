import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { MAX_DEPTH } from "./ArchiveChecker.ts";
import { compress } from "./Compress.ts";
import { extract, MAX_TRAILING_BYTES } from "./Extract.ts";
import {
  compressedAs,
  type Member,
  modeOf,
  put,
  scratch,
  tarOf,
  TEST_KEY,
  tree,
  zipOf,
} from "./TestTrees.ts";
import type { CompressJob, ExtractJob } from "./WorkerJobs.ts";
import { DiskFull, Refused } from "./WorkerRefusals.ts";

/** Files' worker runs as the volume's owner with no capability: a mode refuses it, never root. */
const UNPRIVILEGED = { tags: ["unprivileged"] };

const STAGING = ".alloco-extract-op";

const volume = () => {
  const root = NodePath.join(scratch(), "v");
  NodeFS.mkdirSync(root);
  return root;
};

const extractIn = (root: string, archive: string, extra: Partial<ExtractJob> = {}) =>
  extract(
    {
      exclude: [],
      replace: true,
      volume: root,
      archive,
      into: "",
      staging: STAGING,
      room: null,
      shared: false,
      ...extra,
    },
    TEST_KEY,
  );

const compressIn = (
  root: string,
  source: string,
  archive: string,
  format: string,
  maxBytes: number | null = null,
) =>
  compress(
    {
      exclude: [],
      replace: true,
      volume: root,
      sources: [source],
      archive,
      format,
      maxBytes,
    } satisfies CompressJob,
    TEST_KEY,
  );

const failureOf = (running: Promise<unknown>) =>
  running.then(
    () => undefined,
    (error: unknown) => error,
  );

const unicode: ReadonlyArray<Member> = [
  { name: "pack/" },
  { name: "pack/café/résumé.txt", content: "é" },
  { name: "pack/日本語/テスト.txt", content: "テ" },
  { name: "pack/link", type: "symlink", link: "café/résumé.txt" },
];

const unicodeTree = {
  pack: "/",
  "pack/café": "/",
  "pack/café/résumé.txt": "é",
  "pack/link": "-> café/résumé.txt",
  "pack/日本語": "/",
  "pack/日本語/テスト.txt": "テ",
};

const formats: ReadonlyArray<readonly [string, () => Promise<Buffer>]> = [
  ["plain.tar", () => tarOf(...unicode)],
  ["named-wrong.zip", async () => compressedAs("gz", await tarOf(...unicode))],
  ["a.tar.xz", async () => compressedAs("xz", await tarOf(...unicode))],
  ["a.tar.zst", async () => compressedAs("zst", await tarOf(...unicode))],
  ["a.tar.bz2", async () => compressedAs("bz2", await tarOf(...unicode))],
  ["a.zip", () => zipOf(...unicode)],
  ["spaces and 'quotes'", async () => compressedAs("gz", await tarOf(...unicode))],
];

/** A zip whose directory member holds data: yazl writes none, so one is patched in. */
const zipDirWithData = async () => {
  const zip = await zipOf({ name: "d/" }, { name: "f", content: "x" });
  const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  zip.writeUInt32LE(5, central + 24);
  return zip;
};

/** A zip naming `../../evil`: yazl refuses to write one, so the name is patched in. */
const zipSlip = async () => {
  const zip = await zipOf({ name: "xx/xx/evil", content: "x" });
  const placeholder = Buffer.from("xx/xx/evil");
  for (let at = zip.indexOf(placeholder); at !== -1; at = zip.indexOf(placeholder, at + 1)) {
    zip.write("../../evil", at);
  }
  return zip;
};

const hostile: ReadonlyArray<readonly [string, () => Promise<Buffer>]> = [
  [
    "a hard link to a symlink, then overwritten",
    () =>
      tarOf(
        { name: "s", type: "symlink", link: "x" },
        { name: "h", type: "link", link: "s" },
        { name: "s", content: "ok" },
      ),
  ],
  [
    "a hard link to a FIFO, then overwritten",
    () =>
      tarOf(
        { name: "p", type: "fifo" },
        { name: "h", type: "link", link: "p" },
        { name: "p", content: "ok" },
      ),
  ],
  [
    "a duplicate, big then empty",
    () => tarOf({ name: "big", content: "b".repeat(20_000) }, { name: "big" }),
  ],
  [
    "an entry through a symlink",
    () =>
      tarOf(
        { name: "dir/up", type: "symlink", link: ".." },
        { name: "dir/up/written", content: "x" },
      ),
  ],
  [
    "an entry below a file",
    () => tarOf({ name: "up", content: "x" }, { name: "up/x", content: "x" }),
  ],
  ["a character device", () => tarOf({ name: "null", type: "character-device" })],
  ["a root symlink", () => tarOf({ name: ".", type: "symlink", link: "/etc" })],
  ["dot-dot", () => tarOf({ name: "../x", content: "x" })],
  ["the staging's name", () => tarOf({ name: `${STAGING}/x`, content: "x" })],
  ["another job's scratch name", () => tarOf({ name: ".alloco-pack-0.tmp", content: "x" })],
  [
    `a path more than ${MAX_DEPTH} directories deep`,
    () => tarOf({ name: `${"d/".repeat(MAX_DEPTH)}f`, content: "x" }),
  ],
  [
    "a symlink past PATH_MAX",
    () =>
      tarOf(
        { name: "a", content: "a" },
        { name: "long", type: "symlink", link: `${"a/".repeat(2050)}b` },
      ),
  ],
  [
    "a zip's symlink past PATH_MAX",
    () => zipOf({ name: "long", type: "symlink", link: `${"a/".repeat(2050)}b` }),
  ],
  ["a zip's symlink with a NUL", () => zipOf({ name: "nul", type: "symlink", link: "a\0b" })],
  ["a zip's directory with data", zipDirWithData],
  [
    "compressed zeros past the end",
    async () =>
      compressedAs(
        "zst",
        Buffer.concat([
          await tarOf({ name: "ok.txt", content: "ok" }),
          Buffer.alloc(2 * MAX_TRAILING_BYTES),
        ]),
      ),
  ],
  ["a zip slip", zipSlip],
  [
    "a file over a directory",
    () => tarOf({ name: "new", content: "n" }, { name: "keep", content: "replaces a directory" }),
  ],
  [
    "not an archive",
    () => Promise.resolve(Buffer.from("just text, not a tar at all, nowhere near 512 bytes")),
  ],
  ["an empty tar", () => Promise.resolve(Buffer.alloc(1024))],
  [
    "a truncated gzip",
    async () => compressedAs("gz", await tarOf({ name: "a", content: "a" })).subarray(0, 30),
  ],
  ...(["gz", "zst", "xz", "bz2"] as const).map(
    (format) =>
      [
        `garbage after a ${format} stream`,
        async () =>
          Buffer.concat([
            compressedAs(format, await tarOf({ name: "a", content: "a" })),
            Buffer.from("not part of the archive"),
          ]),
      ] as const,
  ),
];

describe("Extract", () => {
  it.each(formats)("extracts %s by its contents, UTF-8 names included", async (name, make) => {
    const root = volume();
    put(root, `uploads/${name}`, await make());
    NodeFS.mkdirSync(NodePath.join(root, "out"));
    await extractIn(root, `uploads/${name}`, { into: "out" });
    assert.deepStrictEqual(tree(NodePath.join(root, "out")), unicodeTree);
  });

  it("keeps a tar's entry times", async () => {
    const root = volume();
    put(
      root,
      "a.tar.bz2",
      compressedAs("bz2", await tarOf({ name: "pack/a.txt", content: "bzip2" })),
    );
    await extractIn(root, "a.tar.bz2");
    assert.strictEqual(
      NodeFS.statSync(NodePath.join(root, "pack/a.txt")).mtime.getTime(),
      Date.UTC(2020, 0, 2, 3, 4, 5),
    );
  });

  it("replaces files, merges directories, and leaves nothing of the staging", async () => {
    const root = volume();
    put(root, "plugins/old.jar", "old");
    NodeFS.chmodSync(NodePath.join(root, "plugins"), 0o755);
    put(root, "plugins/kept.jar", "kept");
    NodeFS.symlinkSync("/etc/passwd", NodePath.join(root, "plugins/linked"));
    put(
      root,
      "update.tar",
      await tarOf(
        { name: "plugins/", mode: 0o700 },
        { name: "plugins/old.jar", content: "new" },
        { name: "plugins/linked", content: "not a link" },
        { name: "plugins/config/", mode: 0o750 },
        { name: "plugins/config/a.yml", content: "a: 1", mode: 0o4755 },
      ),
    );
    await extractIn(root, "update.tar");
    const { "update.tar": _archive, ...landed } = tree(root);
    assert.deepStrictEqual(landed, {
      plugins: "/",
      "plugins/config": "/",
      "plugins/config/a.yml": "a: 1",
      "plugins/kept.jar": "kept",
      "plugins/linked": "not a link",
      "plugins/old.jar": "new",
    });
    assert.strictEqual(modeOf(NodePath.join(root, "plugins")), 0o755);
    assert.strictEqual(modeOf(NodePath.join(root, "plugins/config")), 0o750);
    assert.strictEqual(modeOf(NodePath.join(root, "plugins/config/a.yml")), 0o755);
  });

  it.each(hostile)("refuses %s, leaving the volume exactly as it was", async (_name, make) => {
    const root = volume();
    put(root, "keep/file", "kept");
    put(root, "in.archive", await make());
    const before = tree(root);
    const error = await failureOf(extractIn(root, "in.archive"));
    assert.instanceOf(error, Refused);
    assert.deepStrictEqual(tree(root), before);
  });

  it.each([
    ["tar", tarOf],
    ["zip", zipOf],
  ] as const)(
    "lands a %s's symlinks as data, wherever they point, and its FIFOs",
    async (_kind, make) => {
      const root = volume();
      put(root, "keep/file", "kept");
      put(
        root,
        "in.archive",
        await make(
          { name: "venv/bin/python", type: "symlink", link: "/usr/local/bin/python3" },
          { name: "venv/up", type: "symlink", link: "../../etc" },
          { name: "console", type: "fifo" },
        ),
      );
      await extractIn(root, "in.archive");
      const { "in.archive": _archive, ...landed } = tree(root);
      assert.deepStrictEqual(landed, {
        console: "|",
        keep: "/",
        "keep/file": "kept",
        venv: "/",
        "venv/bin": "/",
        "venv/bin/python": "-> /usr/local/bin/python3",
        "venv/up": "-> ../../etc",
      });
    },
  );

  it("accepts a tar's own padding after its end", async () => {
    const root = volume();
    const raw = Buffer.concat([
      await tarOf({ name: "ok.txt", content: "ok" }),
      Buffer.alloc(MAX_TRAILING_BYTES - 2048),
    ]);
    put(root, "padded.tar.zst", compressedAs("zst", raw));
    await extractIn(root, "padded.tar.zst");
    assert.strictEqual(tree(root)["ok.txt"], "ok");
  });

  it("stops at the room, leaving nothing behind", async () => {
    const root = volume();
    put(root, "big.tar", await tarOf({ name: "a", content: "a".repeat(10_000) }));
    const error = await failureOf(
      extractIn(root, "big.tar", { room: { bytes: 4096, inodes: null, blockBytes: 4096 } }),
    );
    assert.instanceOf(error, DiskFull);
    assert.deepInclude(error instanceof DiskFull ? error.footprint : {}, { bytes: 12_288 });
    assert.deepStrictEqual(Object.keys(tree(root)), ["big.tar"]);
  });

  it("refuses to merge into a directory it cannot write (unprivileged)", UNPRIVILEGED, async () => {
    const root = volume();
    put(root, "locked/old", "");
    NodeFS.chmodSync(NodePath.join(root, "locked"), 0o500);
    put(root, "a.tar", await tarOf({ name: "locked/x", content: "x" }));
    const error = await failureOf(extractIn(root, "a.tar"));
    assert.instanceOf(error, Refused);
    assert.include(error instanceof Refused ? error.detail : "", "locked is not writable");
  });

  it("refuses a read-only destination (unprivileged)", UNPRIVILEGED, async () => {
    const root = volume();
    put(root, "a.tar", await tarOf({ name: "x", content: "x" }));
    NodeFS.mkdirSync(NodePath.join(root, "ro"));
    NodeFS.chmodSync(NodePath.join(root, "ro"), 0o500);
    const readOnly = await failureOf(extractIn(root, "a.tar", { into: "ro" }));
    assert.include(readOnly instanceof Refused ? readOnly.detail : "", "ro is not writable");
  });

  it("refuses a destination that is not a directory", async () => {
    const root = volume();
    put(root, "a.tar", await tarOf({ name: "x", content: "x" }));
    NodeFS.symlinkSync("/tmp", NodePath.join(root, "elsewhere"));
    const symlinked = await failureOf(extractIn(root, "a.tar", { into: "elsewhere" }));
    assert.include(symlinked instanceof Refused ? symlinked.detail : "", "not a directory");
    const file = await failureOf(extractIn(root, "a.tar", { into: "a.tar" }));
    assert.include(file instanceof Refused ? file.detail : "", "not a directory");
  });

  it("gives a shared volume's entries the group's modes", async () => {
    const root = volume();
    put(
      root,
      "a.tar",
      await tarOf({ name: "d/", mode: 0o700 }, { name: "d/f", content: "f", mode: 0o600 }),
    );
    await extractIn(root, "a.tar", { shared: true });
    assert.strictEqual(modeOf(NodePath.join(root, "d")), 0o2770);
    assert.strictEqual(modeOf(NodePath.join(root, "d/f")), 0o660);
  });
});

describe("Compress", () => {
  const world = () => {
    const root = volume();
    put(root, "world/level.dat", "level");
    put(root, "world/region/r.0.0.mca", "region");
    NodeFS.symlinkSync("level.dat", NodePath.join(root, "world/current"));
    NodeFS.linkSync(NodePath.join(root, "world/level.dat"), NodePath.join(root, "world/level.bak"));
    return root;
  };

  it.each(["zip", "tar", "tar.gz", "tar.xz", "tar.zst"])(
    "packs a directory as %s, and its archive extracts to the same tree",
    async (format) => {
      const root = world();
      const fields = await compressIn(root, "world", `world.${format}`, format);
      assert.strictEqual(
        fields.bytes,
        NodeFS.statSync(NodePath.join(root, `world.${format}`)).size,
      );
      NodeFS.mkdirSync(NodePath.join(root, "out"));
      await extractIn(root, `world.${format}`, { into: "out" });
      assert.deepStrictEqual(
        tree(NodePath.join(root, "out/world")),
        tree(NodePath.join(root, "world")),
      );
    },
  );

  it("packs a symlink as itself", async () => {
    const root = world();
    await compressIn(root, "world/current", "link.tar", "tar");
    const listing = NodeChildProcess.execFileSync(
      "tar",
      ["-tvf", NodePath.join(root, "link.tar")],
      {
        encoding: "utf8",
      },
    );
    assert.match(listing.trim(), /^l.* current -> level\.dat$/u);
  });

  it("names any archive NAME_MAX allows, its temporary name fixed in length", async () => {
    const root = world();
    const name = `${"w".repeat(251)}.zip`;
    await compressIn(root, "world", name, "zip");
    assert.isTrue(NodeFS.existsSync(NodePath.join(root, name)));
  });

  it("refuses to write bzip2, and paths that leave the volume", async () => {
    const root = world();
    const bzip2 = await failureOf(compressIn(root, "world", "w.tar.bz2", "tar.bz2"));
    assert.include(bzip2 instanceof Refused ? bzip2.detail : "", "not written");
    const outside = await failureOf(compressIn(root, "../etc", "w.tar", "tar"));
    assert.include(outside instanceof Refused ? outside.detail : "", "source's path is refused");
  });

  it("packs in place, without itself, and within its room", async () => {
    const root = world();
    await compressIn(root, "world", "world/self.tar", "tar");
    const listing = NodeChildProcess.execFileSync(
      "tar",
      ["-tf", NodePath.join(root, "world/self.tar")],
      {
        encoding: "utf8",
      },
    );
    assert.notInclude(listing, "self.tar");
    assert.notInclude(listing, ".alloco-pack-");
    const full = await failureOf(compressIn(root, "world", "w.tar", "tar", 10));
    assert.instanceOf(full, DiskFull);
    assert.include(full instanceof DiskFull ? full.detail : "", "past the 10 bytes");
    assert.deepStrictEqual(
      NodeFS.readdirSync(root).filter((name) => name !== "world"),
      [],
    );
  });

  it("packs a FIFO into a tar and a zip, as tar and Info-ZIP read them", async () => {
    const root = world();
    NodeChildProcess.execFileSync("mkfifo", [NodePath.join(root, "world/console")]);
    await compressIn(root, "world", "w.tar", "tar");
    await compressIn(root, "world", "w.zip", "zip");
    const tar = NodeChildProcess.execFileSync("tar", ["-tvf", NodePath.join(root, "w.tar")], {
      encoding: "utf8",
    });
    assert.match(tar, /^p.* world\/console$/mu);
    const zip = NodeChildProcess.execFileSync("zipinfo", [NodePath.join(root, "w.zip")], {
      encoding: "utf8",
    });
    assert.match(zip, /^p.* world\/console$/mu);
  });

  it("refuses a tar directory carrying a non-zero size without hanging", async () => {
    const root = volume();
    const header = Buffer.alloc(512);
    header.write("d/", 0, "utf8");
    header.write("0000755\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write("00000000010\0", 124, "ascii");
    header.write("00000000000\0", 136, "ascii");
    header.fill(0x20, 148, 156);
    header[156] = "5".charCodeAt(0);
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    NodeFS.writeFileSync(
      NodePath.join(root, "bad.tar"),
      Buffer.concat([header, Buffer.alloc(512, 0x61), Buffer.alloc(1024)]),
    );
    const error = await failureOf(extractIn(root, "bad.tar"));
    assert.instanceOf(error, Refused);
    assert.include(error instanceof Refused ? error.detail : "", "may not hold data");
  });

  it("refuses staging names that are not an extraction's own", async () => {
    const root = volume();
    NodeFS.writeFileSync(NodePath.join(root, "a.tar"), await tarOf({ name: "a", content: "a" }));
    for (const staging of [".", "..", "", "staging", ".alloco-extract-op/x"]) {
      const error = await failureOf(extractIn(root, "a.tar", { staging }));
      assert.instanceOf(error, Error);
      assert.include(error instanceof Error ? error.message : "", "staging name");
    }
  });

  it("preserves filenames with a leading UTF-8 BOM across compress and extract", async () => {
    const root = volume();
    const bomName = "\uFEFFnotes.txt";
    put(root, `world/${bomName}`, "bom");
    await compressIn(root, "world", "world.tar", "tar");
    const target = volume();
    NodeFS.copyFileSync(NodePath.join(root, "world.tar"), NodePath.join(target, "world.tar"));
    await extractIn(target, "world.tar");
    assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(target, "world")), [bomName]);
    assert.strictEqual(NodeFS.readFileSync(NodePath.join(target, "world", bomName), "utf8"), "bom");
  });

  it("refuses a tar member whose name is not UTF-8 instead of landing it renamed", async () => {
    const root = volume();
    const packed = NodePath.join(scratch(), "latin1");
    NodeFS.mkdirSync(packed);
    NodeFS.writeFileSync(
      Buffer.concat([Buffer.from(`${packed}/`), Buffer.from("caf\xE9.dat", "latin1")]),
      "x",
    );
    NodeChildProcess.execFileSync("tar", [
      "-cf",
      NodePath.join(root, "bad.tar"),
      "-C",
      packed,
      ".",
    ]);
    const error = await failureOf(extractIn(root, "bad.tar"));
    assert.instanceOf(error, Refused);
    assert.include(error instanceof Refused ? error.detail : "", "not UTF-8");
    assert.deepStrictEqual(NodeFS.readdirSync(root), ["bad.tar"]);
  });

  it(
    "refuses to pack a directory it may not read, naming no descriptor path (unprivileged)",
    UNPRIVILEGED,
    async () => {
      const root = world();
      const locked = NodePath.join(root, "world/region");
      NodeFS.chmodSync(locked, 0o000);
      try {
        const error = await failureOf(compressIn(root, "world", "w.tar", "tar"));
        assert.instanceOf(error, Refused);
        const detail = error instanceof Refused ? error.detail : "";
        assert.strictEqual(detail, "region: it cannot be read: permission denied");
        assert.notInclude(detail, "/proc/self/fd");
      } finally {
        NodeFS.chmodSync(locked, 0o755);
      }
    },
  );

  it("refuses a symlink whose target is not UTF-8", async () => {
    const root = world();
    NodeFS.symlinkSync(
      Buffer.from([0x63, 0x61, 0x66, 0xe9]),
      NodePath.join(root, "world/bad-link"),
    );
    const error = await failureOf(compressIn(root, "world", "w.tar", "tar"));
    assert.instanceOf(error, Refused);
    assert.include(error instanceof Refused ? error.detail : "", "not UTF-8");
  });

  it("packs a file its owner may not read, leaving its mode as it was", async () => {
    for (const format of ["tar.gz", "zip"]) {
      const root = world();
      const secret = NodePath.join(root, "world/secret.dat");
      NodeFS.writeFileSync(secret, "classified");
      NodeFS.chmodSync(secret, 0o200);
      await compressIn(root, "world", `w.${format}`, format);
      assert.strictEqual(modeOf(secret), 0o200);
      NodeFS.mkdirSync(NodePath.join(root, "out"));
      await extractIn(root, `w.${format}`, { into: "out" });
      const landed = NodePath.join(root, "out/world/secret.dat");
      assert.strictEqual(modeOf(landed), 0o200);
      NodeFS.chmodSync(landed, 0o600);
      assert.strictEqual(NodeFS.readFileSync(landed, "utf8"), "classified");
    }
  });
});
