/**
 * What the contained worker's tree primitives promise when the tree moves under them or an entry
 * is not what it says: a landed entry never replaces one, a short one is refused, a walk reads
 * only what it saw, and no job lands in alloco's own scratch. Rows that need other users run
 * where the suite runs as root.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import type { Entry } from "./ArchiveChecker.ts";
import { extract } from "./Extract.ts";
import { EXTRACT_PREFIX } from "./Leftovers.ts";
import { Root, walk, Writer } from "./SafeDirectoryTree.ts";
import { put, scratch, tarOf, TEST_KEY, tree } from "./TestTrees.ts";
import { RESTORE_TOOLS, restore } from "./VolumeArchiveJobs.ts";
import { Refused, Stopped } from "./WorkerRefusals.ts";

const ROOT = { tags: ["root"] };

const failureOf = (running: Promise<unknown>) =>
  running.then(
    () => undefined,
    (error: unknown) => error,
  );

const file = (name: string, size: number): Entry => ({
  name,
  kind: "regular file",
  mode: 0o644,
  uid: 0,
  gid: 0,
  size,
  link: "",
  mtime: undefined,
});

/** Runs `use` over a fresh volume directory holding `files`. */
const withRoot = async <A>(
  files: Readonly<Record<string, string>>,
  use: (root: Root, path: string) => Promise<A>,
) => {
  const path = NodePath.join(scratch(), "v");
  NodeFS.mkdirSync(path);
  for (const [name, contents] of Object.entries(files)) put(path, name, contents);
  const root = Root.open(path);
  try {
    return await use(root, path);
  } finally {
    root.close();
  }
};

describe("Tree rules", () => {
  it("never lands an entry over one already there", async () => {
    await withRoot({ kept: "kept" }, async (root, path) => {
      const writer = new Writer(root);
      const failed = await failureOf(writer.write(file("kept", 3), [Buffer.from("new")]));
      assert.instanceOf(failed, Error);
      assert.deepStrictEqual(tree(path), { kept: "kept" });
    });
  });

  it.each([
    { name: "shorter", bytes: "ab" },
    { name: "longer", bytes: "abcd" },
  ])("refuses an entry whose contents run $name than it says", async (row) => {
    await withRoot({}, async (root) => {
      const writer = new Writer(root);
      const failed = await failureOf(writer.write(file("f", 3), [Buffer.from(row.bytes)]));
      assert.instanceOf(failed, Error);
    });
  });

  it("reads a file swapped after the walk saw it as changed, never the newcomer", async () => {
    await withRoot({ f: "seen", other: "swapped in" }, async (root, path) => {
      const failed = await failureOf(
        walk(root, { dir: "" }, (item) => {
          if (item.entry.name !== "f") return;
          NodeFS.renameSync(NodePath.join(path, "other"), NodePath.join(path, "f"));
          // oxlint-disable-next-line no-unused-expressions -- draining the contents is the read.
          [...(item.contents?.() ?? [])];
        }),
      );
      assert.instanceOf(failed, Error);
      assert.include(String(failed), "changed while it was read");
    });
  });

  it("takes a file for a link only while it has another name, not for its inode alone", async () => {
    await withRoot({ new: "new" }, async (root, path) => {
      const { dev, ino } = NodeFS.statSync(NodePath.join(path, "new"), { bigint: true });
      // As if a linked file packed earlier was deleted since, and its inode given to this one.
      const links = { names: new Map([[`${dev}:${ino}`, "old"]]), as: "" };
      const kinds = new Map<string, string>();
      await walk(root, { dir: "", links }, ({ entry }) => {
        kinds.set(entry.name, entry.kind);
      });
      assert.strictEqual(kinds.get("new"), "regular file");
    });
  });

  it("refuses to walk into a directory swapped after it was seen", async () => {
    await withRoot({ "d/seen": "seen", "elsewhere/new": "new" }, async (root, path) => {
      const walked: Array<string> = [];
      const failed = await failureOf(
        walk(root, { dir: "" }, (item) => {
          walked.push(item.entry.name);
          if (item.entry.name !== "d") return;
          NodeFS.renameSync(NodePath.join(path, "d"), NodePath.join(path, "d-old"));
          NodeFS.renameSync(NodePath.join(path, "elsewhere"), NodePath.join(path, "d"));
        }),
      );
      assert.include(String(failed), "changed while it was read");
      assert.notInclude(walked, "d/new");
    });
  });

  it("never extracts into alloco's own scratch at the volume's root", async () => {
    await withRoot({}, async (_root, path) => {
      put(path, "a.tar", await tarOf({ name: "x", content: "x" }));
      const into = `${EXTRACT_PREFIX}someone-else`;
      NodeFS.mkdirSync(NodePath.join(path, into));
      const failed = await failureOf(
        extract(
          {
            volume: path,
            archive: "a.tar",
            into: `${into}`,
            staging: `${EXTRACT_PREFIX}op`,
            room: null,
            shared: false,
            exclude: [],
            replace: true,
          },
          TEST_KEY,
        ),
      );
      assert.instanceOf(failed, Refused);
      assert.deepStrictEqual(tree(NodePath.join(path, into)), {});
    });
  });

  it(
    "refuses a restore over a volume holding another user's entry, deleting nothing",
    ROOT,
    async () => {
      const volume = NodePath.join(scratch(), "v");
      put(volume, "mine/theirs.txt", "theirs");
      NodeFS.chownSync(NodePath.join(volume, "mine/theirs.txt"), 1003, 1003);
      const archive = NodePath.join(scratch(), "in.tar");
      NodeFS.writeFileSync(archive, await tarOf({ name: "./" }, { name: "new", content: "n" }));
      const before = tree(volume);
      const failed = await failureOf(
        restore(
          {
            volume,
            archive,
            source: "backup",
            sha256: "",
            room: { bytes: 1 << 30, inodes: null, blockBytes: 4096 },
            shared: null,
            exclude: [],
          },
          { ...RESTORE_TOOLS, setfacl: "" },
        ),
      );
      assert.isTrue(failed instanceof Stopped && failed.mutated === false);
      assert.deepStrictEqual(tree(volume), before);
    },
  );
});
