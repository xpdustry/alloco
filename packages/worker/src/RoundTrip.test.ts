/**
 * Whatever a compression packs, an extraction lands again: alloco reads back every archive it
 * writes, in every format, everything a server makes in it.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

import { assert, describe, it } from "@effect/vitest";

import { compress } from "./Compress.ts";
import { extract } from "./Extract.ts";
import { put, scratch, TEST_KEY } from "./TestTrees.ts";
import { COMPRESS_FORMATS } from "./WorkerJobs.ts";
import { EXIT_FAILED, JOURNAL_KEY_ENV, RESULT_PREFIX } from "./WorkerProtocol.ts";

const STOPPED = `${RESULT_PREFIX}{"status":"stopped"}`;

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
        sources: ["srv"],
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
        sources: ["srv"],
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
          sources: ["map"],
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
    const job = { volume: root, sources: ["plugins"], maxBytes: null } as const;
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
    const job = { volume: root, sources: ["C:"], maxBytes: null, replace: true } as const;
    await compress({ exclude: [], ...job, archive: "c.zip", format: "zip" }, TEST_KEY).then(
      () => assert.fail("a zip would land it at a drive's root"),
      (error: unknown) =>
        assert.include(String(error), "C:: ZIP treats names like C: as drive paths"),
    );
    assert.isFalse(NodeFS.existsSync(NodePath.join(root, "c.zip")));
  });

  it.each(COMPRESS_FORMATS)(
    "packs several files and folders under their own names as %s",
    async (format) => {
      const root = NodePath.join(scratch(), "v");
      put(root, "srv/a.txt", "a");
      put(root, "srv/world/level.dat", "level");
      NodeFS.linkSync(
        NodePath.join(root, "srv/world/level.dat"),
        NodePath.join(root, "srv/world/linked.dat"),
      );
      put(root, "srv/plugins/level.dat", "another level");
      NodeFS.linkSync(
        NodePath.join(root, "srv/plugins/level.dat"),
        NodePath.join(root, "srv/plugins/linked.dat"),
      );
      put(root, "srv/left.txt", "not picked");
      const archive = `srv/picked.${format}`;
      await compress(
        {
          exclude: ["srv/plugins/managed.yml"],
          replace: false,
          volume: root,
          sources: ["srv/a.txt", "srv/world", "srv/plugins"],
          archive,
          format,
          maxBytes: null,
        },
        TEST_KEY,
      );
      NodeFS.mkdirSync(NodePath.join(root, "out"));
      await extractInto(root, archive, "out");
      assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(root, "out")).toSorted(), [
        "a.txt",
        "plugins",
        "world",
      ]);
      for (const [path, content] of [
        ["world/linked.dat", "level"],
        ["plugins/linked.dat", "another level"],
      ] as const) {
        assert.strictEqual(NodeFS.readFileSync(NodePath.join(root, "out", path), "utf8"), content);
      }
    },
  );

  /** The worker as its container runs it: a process of its own, saying how it ended. */
  const spawned = (job: object) => {
    const worker = NodeChildProcess.spawn(
      process.execPath,
      [NodePath.join(import.meta.dirname, "Main.ts"), "compress", JSON.stringify(job)],
      { env: { ...process.env, [JOURNAL_KEY_ENV]: TEST_KEY.toString("hex") } },
    );
    let said = "";
    worker.stderr.on("data", (chunk: Buffer) => (said += chunk.toString()));
    const ended = new Promise<{ code: number | null; said: string }>((resolve) =>
      worker.once("close", (code) => resolve({ code, said })),
    );
    return { worker, ended };
  };

  it("packs as a process of its own", async () => {
    const root = NodePath.join(scratch(), "v");
    put(root, "a", "data");
    const { ended } = spawned({
      exclude: [],
      replace: false,
      volume: root,
      sources: ["a"],
      archive: "a.zip",
      format: "zip",
      maxBytes: null,
    });
    const { code, said } = await ended;
    assert.strictEqual(code, 0, said);
    assert.match(said, new RegExp(`^${RESULT_PREFIX}.*"status":"ok"`, "mu"));
    assert.deepStrictEqual(NodeFS.readdirSync(root).toSorted(), ["a", "a.zip"]);
  });

  it.each(COMPRESS_FORMATS)(
    "leaves nothing of a %s it is stopped while writing, and keeps the one there",
    async (format) => {
      const root = NodePath.join(scratch(), "v");
      const archive = `a.${format}`;
      put(root, "a", "data");
      put(root, archive, "theirs");
      // Sparse, and long enough to pack that the signal always finds the worker at it.
      NodeFS.truncateSync(NodePath.join(root, "a"), 64 * 1024 ** 3);
      const started = new Promise<"started">((resolve) => {
        const watcher = NodeFS.watch(root, (_event, name) => {
          if (name?.startsWith(".alloco-pack-") !== true) return;
          watcher.close();
          resolve("started");
        });
      });
      const { worker, ended } = spawned({
        exclude: [],
        replace: true,
        volume: root,
        sources: ["a"],
        archive,
        format,
        // The plain tar would otherwise fill the disk if the signal were lost.
        maxBytes: 8 * 1024 ** 3,
      });
      assert.strictEqual(await Promise.race([started, ended]), "started");
      worker.kill("SIGTERM");
      const { code, said } = await ended;
      assert.strictEqual(code, EXIT_FAILED, said);
      assert.include(said, STOPPED);
      assert.deepStrictEqual(NodeFS.readdirSync(root).toSorted(), ["a", archive]);
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(root, archive), "utf8"), "theirs");
    },
  );

  it.each(COMPRESS_FORMATS)(
    "keeps a file linked from two sources whole in a %s",
    async (format) => {
      const root = NodePath.join(scratch(), "v");
      put(root, "srv/dir/a", "shared");
      NodeFS.linkSync(NodePath.join(root, "srv/dir/a"), NodePath.join(root, "srv/b"));
      const archive = `srv/x.${format}`;
      await compress(
        {
          exclude: [],
          replace: false,
          volume: root,
          sources: ["srv/dir", "srv/b"],
          archive,
          format,
          maxBytes: null,
        },
        TEST_KEY,
      );
      NodeFS.mkdirSync(NodePath.join(root, "out"));
      await extractInto(root, archive, "out");
      const stats = ["out/dir/a", "out/b"].map((path) =>
        NodeFS.statSync(NodePath.join(root, path)),
      );
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(root, "out/b"), "utf8"), "shared");
      // A zip has no hard links: each name there is a file of its own.
      assert.strictEqual(stats[0]?.ino === stats[1]?.ino, format !== "zip");
    },
  );

  it.each(COMPRESS_FORMATS)(
    "tells how much of a %s it has read, up to all of it",
    async (format) => {
      const root = NodePath.join(scratch(), "v");
      put(root, "srv/a", "x".repeat(3 * 1024 * 1024));
      put(root, "srv/dir/b", "y".repeat(1024 * 1024));
      NodeFS.linkSync(NodePath.join(root, "srv/dir/b"), NodePath.join(root, "srv/linked"));
      const told: Array<{ readonly done: number; readonly total: number }> = [];
      await compress(
        {
          exclude: [],
          replace: false,
          volume: root,
          sources: ["srv/a", "srv/dir", "srv/linked"],
          archive: `srv/x.${format}`,
          format,
          maxBytes: null,
        },
        TEST_KEY,
        undefined,
        (progress) => told.push(progress),
      );
      // A zip has no hard links, so it reads the linked file once for each name.
      const total = (format === "zip" ? 5 : 4) * 1024 * 1024;
      assert.deepStrictEqual(told[0], { done: 0, total });
      assert.deepStrictEqual(told.at(-1), { done: total, total });
      const done = told.map((each) => each.done);
      assert.deepStrictEqual(
        done,
        [...new Set(done)].toSorted((a, b) => a - b),
      );
      assert.isAbove(done.length, 2);
    },
  );

  it.each(COMPRESS_FORMATS)(
    "packs what a linked name holds into a %s, whatever became of the other",
    async (format) => {
      const root = NodePath.join(scratch(), "v");
      put(root, "srv/a", "shared".repeat(1024));
      put(root, "srv/b", "between");
      NodeFS.linkSync(NodePath.join(root, "srv/a"), NodePath.join(root, "srv/c"));
      let swapped = false;
      await compress(
        {
          exclude: [],
          replace: false,
          volume: root,
          sources: ["srv/a", "srv/b", "srv/c"],
          archive: `srv/x.${format}`,
          format,
          maxBytes: null,
        },
        TEST_KEY,
        undefined,
        ({ done }) => {
          if (done === 0 || swapped) return;
          swapped = true;
          put(root, "srv/new", "replaced");
          NodeFS.renameSync(NodePath.join(root, "srv/new"), NodePath.join(root, "srv/a"));
        },
      );
      assert.isTrue(swapped);
      NodeFS.mkdirSync(NodePath.join(root, "out"));
      await extractInto(root, `srv/x.${format}`, "out");
      assert.strictEqual(
        NodeFS.readFileSync(NodePath.join(root, "out/c"), "utf8"),
        "shared".repeat(1024),
      );
    },
  );

  it.each(["zip", "tar.gz"] as const)(
    "hears the signal among thousands of empty folders, packing a %s",
    async (format) => {
      const root = NodePath.join(scratch(), "v");
      for (let index = 0; index < 20_000; index += 1) {
        NodeFS.mkdirSync(NodePath.join(root, "a", String(index)), { recursive: true });
      }
      const { worker, ended } = spawned({
        exclude: [],
        replace: false,
        volume: root,
        sources: ["a"],
        archive: `a.${format}`,
        format,
        maxBytes: null,
      });
      worker.stderr.once("data", () => worker.kill("SIGTERM"));
      const { code, said } = await ended;
      assert.strictEqual(code, EXIT_FAILED, said);
      assert.include(said, STOPPED);
      assert.deepStrictEqual(NodeFS.readdirSync(root), ["a"]);
    },
  );

  const packing = () => {
    const root = NodePath.join(scratch(), "v");
    for (let file = 0; file < 300; file += 1) put(root, `a/${file}`, "x".repeat(2000));
    return {
      root,
      ...spawned({
        exclude: [],
        replace: false,
        volume: root,
        sources: ["a"],
        archive: "a.zip",
        format: "zip",
        maxBytes: null,
      }),
    };
  };

  // Half the runs are asked while they pack, half up to 55 ms after their last byte read: the
  // rename comes some 20 to 70 ms after it, so these go either way.
  it.each(Array.from({ length: 24 }, (_, index) => index))(
    "says it stopped only with nothing made, and that it is done only with its archive (%i)",
    async (index) => {
      const { root, worker, ended } = packing();
      const percent = Math.min(index * 8.3, 100);
      let heard = "";
      let asked = false;
      // It listens by the time it first speaks.
      worker.stderr.on("data", (chunk: Buffer) => {
        heard += chunk.toString();
        const read = Number(/.*"done":(\d+),"total":600000\}\n/su.exec(heard)?.[1] ?? -1);
        if (asked || read < percent * 6000) return;
        asked = true;
        // oxlint-disable-next-line alloco/no-real-time-wait-in-tests -- a signal at any moment is what this tests; nothing waits for it.
        void NodeTimersPromises.setTimeout(Math.max(index - 12, 0) * 5).then(() =>
          worker.kill("SIGTERM"),
        );
      });
      const { said } = await ended;
      const stopped = said.includes(STOPPED);
      assert.strictEqual(stopped, !said.includes('"status":"ok"'), said);
      assert.deepStrictEqual(NodeFS.readdirSync(root).toSorted(), stopped ? ["a"] : ["a", "a.zip"]);
    },
  );

  it("is done once its archive is there, though asked to stop right then", async () => {
    const { root, worker, ended } = packing();
    const watcher = NodeFS.watch(root, (_event, name) => {
      if (name === "a.zip") worker.kill("SIGTERM");
    });
    const { said } = await ended;
    watcher.close();
    assert.include(said, '"status":"ok"');
    assert.deepStrictEqual(NodeFS.readdirSync(root).toSorted(), ["a", "a.zip"]);
  });
});
