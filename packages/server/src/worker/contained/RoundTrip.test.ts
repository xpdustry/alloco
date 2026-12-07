/**
 * Whatever a compression packs, an extraction lands again: alloco reads back every archive it
 * writes, in every format, everything a server makes in it.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { compress } from "./Compress.ts";
import { extract } from "./Extract.ts";
import { COMPRESS_FORMATS } from "./Jobs.ts";
import { put, scratch, TEST_KEY } from "./TestTrees.ts";

/** Whole even seconds: a zip keeps times as MS-DOS does, to two seconds. */
const STAMP = new Date(Date.UTC(2021, 5, 6, 7, 8, 10));

/** Kind, mode, contents or target, and time of every entry below `root`. */
const described = (root: string) => {
  const found: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const name of NodeFS.readdirSync(dir).toSorted()) {
      const path = NodePath.join(dir, name);
      const child = rel === "" ? name : `${rel}/${name}`;
      const stat = NodeFS.lstatSync(path);
      const mode = (stat.mode & 0o7777).toString(8);
      if (stat.isSymbolicLink()) found[child] = `-> ${NodeFS.readlinkSync(path)}`;
      else if (stat.isFIFO()) found[child] = `| ${mode}`;
      else if (stat.isDirectory()) {
        found[child] = `/ ${mode}`;
        walk(path, child);
      } else {
        NodeFS.chmodSync(path, stat.mode | 0o400);
        found[child] = `${mode} ${stat.mtime.toISOString()} ${NodeFS.readFileSync(path, "utf8")}`;
        NodeFS.chmodSync(path, stat.mode);
      }
    }
  };
  walk(root, "");
  return found;
};

/** What a server keeps: odd modes, links of every kind, a FIFO, a file only its owner may write. */
const serverTree = (root: string) => {
  put(root, "srv/world/level.dat", "level");
  put(root, "srv/plugins/a.jar", "jar");
  NodeFS.chmodSync(NodePath.join(root, "srv/plugins/a.jar"), 0o755);
  put(root, "srv/secret.key", "only written");
  NodeFS.chmodSync(NodePath.join(root, "srv/secret.key"), 0o200);
  NodeFS.mkdirSync(NodePath.join(root, "srv/empty"), { mode: 0o750 });
  NodeFS.chmodSync(NodePath.join(root, "srv/empty"), 0o750);
  NodeFS.mkdirSync(NodePath.join(root, "srv/venv/bin"), { recursive: true });
  NodeFS.symlinkSync("/usr/local/bin/python3", NodePath.join(root, "srv/venv/bin/python"));
  NodeFS.symlinkSync("../../world", NodePath.join(root, "srv/venv/bin/up"));
  NodeFS.symlinkSync("world/level.dat", NodePath.join(root, "srv/current"));
  NodeChildProcess.execFileSync("mkfifo", ["-m", "620", NodePath.join(root, "srv/console")]);
  for (const file of ["world/level.dat", "plugins/a.jar", "secret.key"]) {
    NodeFS.utimesSync(NodePath.join(root, "srv", file), STAMP, STAMP);
  }
};

const extractInto = (volume: string, archive: string, into: string) =>
  extract(
    {
      exclude: [],
      replace: true,
      volume,
      archive,
      into,
      staging: ".alloco-extract-op",
      room: null,
      shared: false,
    },
    TEST_KEY,
  );

describe("Compress then Extract", () => {
  it.each(COMPRESS_FORMATS)("lands again everything it packs as %s", async (format) => {
    const root = NodePath.join(scratch(), "v");
    serverTree(root);
    await compress(
      {
        exclude: [],
        replace: true,
        volume: root,
        source: "srv",
        archive: `srv.${format}`,
        format,
        maxBytes: null,
      },
      TEST_KEY,
    );
    NodeFS.mkdirSync(NodePath.join(root, "out"));
    await extractInto(root, `srv.${format}`, "out");
    assert.deepStrictEqual(
      described(NodePath.join(root, "out/srv")),
      described(NodePath.join(root, "srv")),
    );
  });

  it("keeps a tar's hard links as links", async () => {
    const root = NodePath.join(scratch(), "v");
    put(root, "srv/a", "same");
    NodeFS.linkSync(NodePath.join(root, "srv/a"), NodePath.join(root, "srv/b"));
    await compress(
      {
        exclude: [],
        replace: true,
        volume: root,
        source: "srv",
        archive: "s.tar.zst",
        format: "tar.zst",
        maxBytes: null,
      },
      TEST_KEY,
    );
    NodeFS.mkdirSync(NodePath.join(root, "out"));
    await extractInto(root, "s.tar.zst", "out");
    const [a, b] = ["a", "b"].map((name) => NodeFS.statSync(NodePath.join(root, "out/srv", name)));
    assert.strictEqual(a?.ino, b?.ino);
  });

  it("packs exactly the entry it is given, not its prefix's siblings", async () => {
    const root = NodePath.join(scratch(), "v");
    put(root, "map/level.dat", "map");
    put(root, "map2/level.dat", "map2");
    put(root, "map.bak", "backup");
    for (const format of COMPRESS_FORMATS) {
      await compress(
        {
          exclude: [],
          replace: true,
          volume: root,
          source: "map",
          archive: `m.${format}`,
          format,
          maxBytes: null,
        },
        TEST_KEY,
      );
      const out = NodePath.join(root, `out-${format}`);
      NodeFS.mkdirSync(out);
      await extractInto(root, `m.${format}`, `out-${format}`);
      assert.deepStrictEqual(NodeFS.readdirSync(out), ["map"], format);
      assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(out, "map")), ["level.dat"], format);
    }
  });

  it("reads back what GNU tar wrote of the same tree", async () => {
    const root = NodePath.join(scratch(), "v");
    serverTree(root);
    NodeFS.chmodSync(NodePath.join(root, "srv/secret.key"), 0o600);
    NodeChildProcess.execFileSync("tar", [
      "-czf",
      NodePath.join(root, "gnu.tgz"),
      "-C",
      root,
      "srv",
    ]);
    NodeFS.mkdirSync(NodePath.join(root, "out"));
    await extractInto(root, "gnu.tgz", "out");
    assert.deepStrictEqual(
      described(NodePath.join(root, "out/srv")),
      described(NodePath.join(root, "srv")),
    );
  });

  it("refuses a zip of a name holding a backslash, naming it, and a tar carries it", async () => {
    const root = NodePath.join(scratch(), "v");
    // A plugin that joined a path with Windows separators made this one literal name.
    put(root, "plugins/Foo\\config.yml", "written by a buggy plugin");
    put(root, "restore/plugins/Foo/config.yml", "the owner's real config");
    const job = { volume: root, source: "plugins", maxBytes: null } as const;
    await compress(
      { exclude: [], replace: true, ...job, archive: "p.zip", format: "zip" },
      TEST_KEY,
    ).then(
      () => assert.fail("a zip would land it as plugins/Foo/config.yml"),
      (error: unknown) =>
        assert.include(
          String(error),
          "Foo\\config.yml: ZIP treats backslashes as folder separators",
        ),
    );
    assert.isFalse(NodeFS.existsSync(NodePath.join(root, "p.zip")));
    await compress(
      { exclude: [], replace: true, ...job, archive: "p.tar.gz", format: "tar.gz" },
      TEST_KEY,
    );
    await extractInto(root, "p.tar.gz", "restore");
    const restored = NodePath.join(root, "restore/plugins");
    assert.deepStrictEqual(NodeFS.readdirSync(restored).toSorted(), ["Foo", "Foo\\config.yml"]);
    assert.strictEqual(
      NodeFS.readFileSync(NodePath.join(restored, "Foo/config.yml"), "utf8"),
      "the owner's real config",
    );
  });

  it("refuses a zip of a name a reader takes for a drive, naming it", async () => {
    const root = NodePath.join(scratch(), "v");
    put(root, "C:/boot.ini", "a folder a server named C:");
    const job = { volume: root, source: "C:", maxBytes: null, replace: true } as const;
    await compress({ exclude: [], ...job, archive: "c.zip", format: "zip" }, TEST_KEY).then(
      () => assert.fail("a zip would land it at a drive's root"),
      (error: unknown) =>
        assert.include(String(error), "C:: ZIP treats names like C: as drive paths"),
    );
    assert.isFalse(NodeFS.existsSync(NodePath.join(root, "c.zip")));
  });
});
