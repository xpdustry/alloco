/**
 * A merge journal is alloco's instruction to itself: what to move back after a kill. Whoever can
 * write at a volume's root (the server running in it) can leave a file shaped like one. Recovery
 * acts only on a journal whose MAC proves alloco wrote it for that very staging, never moves a
 * path alloco manages for a server, and never removes a staging that may hold an original.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it, vi } from "@effect/vitest";

import { compress } from "./Compress.ts";
import { extract } from "./Extract.ts";
import { remove } from "./FileMutations.ts";
import { sweep } from "./Leftovers.ts";
import { RENAME_EXCHANGE, RENAME_NOREPLACE } from "./Libc.ts";
import * as MergeJournal from "./MergeJournal.ts";
import { Root } from "./SafeDirectoryTree.ts";
import { put, runJob, scratch, tarOf, TEST_KEY, TEST_SWEEP, tree } from "./TestTrees.ts";

const STAGING = ".alloco-extract-op";
const SECRET = "db-password=top-secret";
const UNPRIVILEGED = { tags: ["unprivileged"] };

const inodeOf = (path: string) => {
  const stat = NodeFS.lstatSync(path, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
};

const inRoot = <A>(root: string, use: (pinned: Root) => A): A => {
  const pinned = Root.open(root);
  try {
    return use(pinned);
  } finally {
    pinned.close();
  }
};

/** A journal as alloco lays one out, MAC'd under `key` for `staging`. */
const signed = (key: Buffer, staging: string, journal: unknown) => {
  const json = JSON.stringify(journal);
  const mac = NodeCrypto.createHmac("sha256", key).update(`${staging}\n${json}`).digest("hex");
  return `${mac}\n${json}`;
};

/**
 * A volume holding a server's configuration, an empty staging, and beside it a journal that
 * says the configuration is the staging's own entry, moved in: `text` makes the journal's file.
 */
const naming = (text: (journal: unknown) => string) => {
  const root = NodePath.join(scratch(), "v");
  put(root, "conf/server.properties", SECRET);
  NodeFS.mkdirSync(NodePath.join(root, STAGING));
  const journal = {
    into: "conf",
    moves: [
      {
        child: "server.properties",
        swap: false,
        inode: inodeOf(NodePath.join(root, "conf/server.properties")),
      },
    ],
  };
  put(root, `${STAGING}.journal`, text(journal));
  return root;
};

const ALONE = { conf: "/", "conf/server.properties": SECRET };

describe("Recovery of a merge journal", () => {
  it.each([
    ["no MAC at all", (journal: unknown) => JSON.stringify(journal)],
    [
      "a MAC under another key",
      (journal: unknown) => signed(Buffer.alloc(32, 9), STAGING, journal),
    ],
    ["a MAC for another staging", (journal: unknown) => signed(TEST_KEY, `${STAGING}-2`, journal)],
  ])("moves nothing for a journal with %s: the sweep takes it as a leftover", (_, text) => {
    const root = naming(text);
    inRoot(root, (pinned) => sweep(pinned, TEST_SWEEP));
    assert.deepStrictEqual(tree(root), ALONE);
  });

  it("acts on alloco's own, yet never moves a path alloco manages", () => {
    // Alloco's own journal is followed: the barrier above is its MAC.
    const followed = naming((journal) => signed(TEST_KEY, STAGING, journal));
    inRoot(followed, (pinned) => sweep(pinned, TEST_SWEEP));
    assert.deepStrictEqual(tree(followed), { conf: "/" });
    const root = naming((journal) => signed(TEST_KEY, STAGING, journal));
    inRoot(root, (pinned) => sweep(pinned, { key: TEST_KEY, keep: ["conf/server.properties"] }));
    // What it did not move back may have swapped something out: the staging is kept.
    assert.deepStrictEqual(tree(root), { ...ALONE, "alloco-unrestored-op": "/" });
  });

  it("leaves a folder alloco created in place when a managed file landed in it since", () => {
    const root = NodePath.join(scratch(), "v");
    put(root, `${STAGING}/cfg/added`, "from the archive");
    inRoot(root, (pinned) => {
      MergeJournal.begin(pinned, STAGING, "", [{ child: "cfg", swap: false }], TEST_KEY);
      pinned.rename(`${STAGING}/cfg`, "cfg", RENAME_NOREPLACE);
    });
    // Killed here; a start then renders the server's configuration into the new folder.
    put(root, "cfg/server.properties", SECRET);
    inRoot(root, (pinned) => sweep(pinned, { key: TEST_KEY, keep: ["cfg/server.properties"] }));
    assert.deepInclude(tree(root), {
      "cfg/server.properties": SECRET,
      "cfg/added": "from the archive",
    });
    assert.deepStrictEqual(
      NodeFS.readdirSync(root).filter((name) => name.startsWith(".alloco-")),
      [],
    );
  });

  it("sweeps no leftover-shaped path alloco manages", () => {
    const root = NodePath.join(scratch(), "v");
    put(root, ".alloco-1.tmp", SECRET);
    put(root, ".alloco-2.tmp", "half a save");
    inRoot(root, (pinned) => sweep(pinned, { key: TEST_KEY, keep: [".alloco-1.tmp"] }));
    assert.deepStrictEqual(tree(root), { ".alloco-1.tmp": SECRET });
  });

  /** A merge killed right after it swapped `out/f` with the staged one. */
  const swapped = () => {
    const root = NodePath.join(scratch(), "v");
    put(root, "out/f", "old f");
    put(root, `${STAGING}/f`, "new f");
    inRoot(root, (pinned) => {
      MergeJournal.begin(pinned, STAGING, "out", [{ child: "f", swap: true }], TEST_KEY);
      pinned.rename(`${STAGING}/f`, "out/f", RENAME_EXCHANGE);
    });
    return root;
  };

  /** Recovers with every rename refused, then sweeps as the next job does. */
  const stuck = (root: string) =>
    inRoot(root, (pinned) => {
      const busy = Object.assign(new Error("rename: EBUSY"), { code: "EBUSY" });
      MergeJournal.recover(
        pinned,
        STAGING,
        "alloco-unrestored-op",
        TEST_SWEEP,
        (from, to, flags) => {
          if (from.startsWith("out/")) throw busy;
          pinned.rename(from, to, flags);
        },
      );
      sweep(pinned, TEST_SWEEP);
    });

  it("keeps the staging, which holds the original, when the undo is stuck", () => {
    const root = swapped();
    stuck(root);
    assert.deepStrictEqual(tree(root), {
      "alloco-unrestored-op": "/",
      "alloco-unrestored-op/f": "old f",
      out: "/",
      "out/f": "new f",
    });
  });

  it("keeps it under a fresh name when something already took its name", () => {
    const root = swapped();
    put(root, "alloco-unrestored-op", "a server's own file");
    stuck(root);
    const kept = NodeFS.readdirSync(root).filter((name) =>
      /^alloco-unrestored-op-[0-9a-f]{8}$/u.test(name),
    );
    assert.lengthOf(kept, 1);
    assert.deepInclude(tree(root), {
      "alloco-unrestored-op": "a server's own file",
      [`${kept[0]}/f`]: "old f",
    });
  });

  const failure = (code: string, errno: number) =>
    Object.assign(new Error(`${code}: read`), { code, errno, syscall: "read" });

  it.each([
    ["EMFILE", -24],
    ["ENOMEM", -12],
  ])(
    "deletes nothing while the journal cannot be read (%s), then undoes the merge",
    (code, errno) => {
      const root = swapped();
      const before = tree(root);
      const read = vi.spyOn(MergeJournal.durable, "read").mockImplementation(() => {
        throw failure(code, errno);
      });
      try {
        assert.throws(
          () => inRoot(root, (pinned) => sweep(pinned, TEST_SWEEP)),
          `${STAGING}.journal cannot be read`,
        );
      } finally {
        read.mockRestore();
      }
      assert.deepStrictEqual(tree(root), before);
      inRoot(root, (pinned) => sweep(pinned, TEST_SWEEP));
      assert.deepStrictEqual(tree(root), { out: "/", "out/f": "old f" });
    },
  );

  it("undoes the merge from a journal whose mode was changed (unprivileged)", UNPRIVILEGED, () => {
    const root = swapped();
    put(root, "gone", "gone");
    NodeFS.chmodSync(NodePath.join(root, `${STAGING}.journal`), 0o000);
    remove({ volume: root, path: "gone", exclude: [] }, TEST_KEY);
    assert.deepStrictEqual(tree(root), { out: "/", "out/f": "old f" });
  });

  it("sets the originals aside once, and says where, when alloco's own journal is damaged", async () => {
    const root = naming(() => signed(TEST_KEY, STAGING, { version: 2 }));
    put(root, `${STAGING}/f`, "old f");
    put(root, "gone", "gone");
    const job = { volume: root, path: "gone", exclude: [] };
    const first = await runJob("remove", job);
    assert.strictEqual(first.result["status"], "refused");
    assert.include(first.line, "alloco-unrestored-op");
    const kept = { ...ALONE, "alloco-unrestored-op": "/", "alloco-unrestored-op/f": "old f" };
    assert.deepStrictEqual(tree(root), { ...kept, gone: "gone" });
    const second = await runJob("remove", job);
    assert.strictEqual(second.code, 0, second.line);
    assert.deepStrictEqual(tree(root), kept);
  });

  it("does the same when the disk cannot give the journal back", () => {
    const root = swapped();
    const read = vi.spyOn(MergeJournal.durable, "read").mockImplementation(() => {
      throw failure("EIO", -5);
    });
    try {
      assert.throws(
        () => inRoot(root, (pinned) => sweep(pinned, TEST_SWEEP)),
        "alloco-unrestored-op",
      );
      inRoot(root, (pinned) => sweep(pinned, TEST_SWEEP));
    } finally {
      read.mockRestore();
    }
    assert.deepStrictEqual(tree(root), {
      "alloco-unrestored-op": "/",
      "alloco-unrestored-op/f": "old f",
      out: "/",
      "out/f": "new f",
    });
  });

  it("sweeps a forged journal of any size unread, its staging there or not", async () => {
    const root = NodePath.join(scratch(), "v");
    put(root, "gone", "gone");
    put(root, `${STAGING}/f`, "forged");
    for (const staging of [STAGING, `${STAGING}-2`]) {
      const path = NodePath.join(root, `${staging}.journal`);
      put(root, `${staging}.journal`, "");
      NodeFS.truncateSync(path, 3 * 1024 ** 3);
    }
    const ran = await runJob("remove", { volume: root, path: "gone", exclude: [] });
    assert.strictEqual(ran.code, 0, ran.line);
    assert.deepStrictEqual(tree(root), {});
  });

  it("refuses a merge whose journal would be too large, before anything moves", () => {
    const root = NodePath.join(scratch(), "v");
    const name = "x".repeat(250);
    put(root, `${STAGING}/${name}`, "new");
    const moves = Array.from({ length: 30_000 }, () => ({ child: name, swap: false }));
    const before = tree(root);
    assert.throws(
      () => inRoot(root, (pinned) => MergeJournal.begin(pinned, STAGING, "", moves, TEST_KEY)),
      "Extract it into a new folder",
    );
    assert.deepStrictEqual(tree(root), before);
  });

  it.each([
    [
      "saved it again under a new inode",
      (out: string) => {
        NodeFS.writeFileSync(`${out}/f.tmp`, "saved since");
        NodeFS.renameSync(`${out}/f.tmp`, `${out}/f`);
      },
      { "out/f": "saved since" },
    ],
    ["deleted it", (out: string) => NodeFS.unlinkSync(`${out}/f`), {}],
  ])("keeps the original of a replaced file when the server %s", (_, change, left) => {
    const root = swapped();
    change(NodePath.join(root, "out"));
    inRoot(root, (pinned) => sweep(pinned, TEST_SWEEP));
    assert.deepStrictEqual(tree(root), {
      "alloco-unrestored-op": "/",
      "alloco-unrestored-op/f": "old f",
      out: "/",
      ...left,
    });
  });

  it.each([
    ["a folder", (path: string) => NodeFS.mkdirSync(path)],
    ["a symlink", (path: string) => NodeFS.symlinkSync("/etc/passwd", path)],
    ["a FIFO", (path: string) => NodeChildProcess.execFileSync("mkfifo", [path])],
  ])("sweeps %s in a journal's place: alloco writes only files", (_, make) => {
    const root = NodePath.join(scratch(), "v");
    put(root, "kept", "kept");
    make(NodePath.join(root, `${STAGING}.journal`));
    inRoot(root, (pinned) => sweep(pinned, TEST_SWEEP));
    assert.deepStrictEqual(tree(root), { kept: "kept" });
  });

  it("makes the journal durable, then its name, before anything moves", () => {
    const root = NodePath.join(scratch(), "v");
    put(root, `${STAGING}/f`, "new f");
    const seen: Array<ReadonlyArray<string>> = [];
    const sync = vi.spyOn(MergeJournal.durable, "sync").mockImplementation((fd) => {
      seen.push(
        NodeFS.readdirSync(root).filter(
          (name) => name.endsWith(".journal") || name.endsWith(".tmp"),
        ),
      );
      NodeFS.fsyncSync(fd);
    });
    try {
      inRoot(root, (pinned) =>
        MergeJournal.begin(pinned, STAGING, "", [{ child: "f", swap: false }], TEST_KEY),
      );
    } finally {
      sync.mockRestore();
    }
    // The file's bytes while it is still the temporary, then the root once it is renamed in.
    assert.deepStrictEqual(seen, [[`${STAGING}.journal.tmp`], [`${STAGING}.journal`]]);
  });
});

describe("alloco's names at a volume's root", () => {
  it.each([false, true])(
    "refuse an archive entry or a compression target, replace %s",
    async (replace) => {
      const root = NodePath.join(scratch(), "v");
      put(root, "a.tar", await tarOf({ name: ".alloco-extract-x.journal", content: "x" }));
      put(root, "src/f", "f");
      const refusal = (job: Promise<unknown>) =>
        job.then(
          () => "landed",
          (error: unknown) => String(error),
        );
      const extracted = await refusal(
        extract(
          {
            volume: root,
            archive: "a.tar",
            into: "",
            staging: STAGING,
            room: null,
            shared: false,
            exclude: [],
            replace,
          },
          TEST_KEY,
        ),
      );
      const packed = await refusal(
        compress(
          {
            volume: root,
            sources: ["src"],
            archive: ".alloco-x.tar",
            format: "tar",
            maxBytes: null,
            exclude: [],
            replace,
          },
          TEST_KEY,
        ),
      );
      assert.include(extracted, "reserved for alloco");
      assert.include(packed, "reserved for alloco");
      assert.deepStrictEqual(NodeFS.readdirSync(root).toSorted(), ["a.tar", "src"]);
    },
  );
});
