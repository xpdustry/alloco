/** What the next file job does with the names an interrupted one left at a volume's root. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it, vi } from "@effect/vitest";

import { compress } from "./Compress.ts";
import { durable, extract } from "./Extract.ts";
import { sweep } from "./Leftovers.ts";
import { Root } from "./SafeDirectoryTree.ts";
import { put, runJob, scratch, tarOf, tree } from "./TestTrees.ts";

const STAGING = ".alloco-extract-op";
const MERGING = ".alloco-merge-op";
const VISIBLE = "alloco-unrestored-op";
const UNPRIVILEGED = { tags: ["unprivileged"] };

const removing = (volume: string) => runJob("remove", { volume, path: "gone", exclude: [] });

describe("The next file job", () => {
  it.each([
    ["a folder it may not open", (path: string) => NodeFS.mkdirSync(path, { mode: 0 }), "/"],
    ["a file", (path: string) => NodeFS.writeFileSync(path, "x"), "x"],
    ["a symlink", (path: string) => NodeFS.symlinkSync("/etc", path), "-> /etc"],
    ["a FIFO", (path: string) => NodeChildProcess.execFileSync("mkfifo", [path]), "|"],
  ])("shows %s left mid-merge, whatever it is, and does its work", async (_, make, shown) => {
    const root = NodePath.join(scratch(), "v");
    put(root, "gone", "gone");
    make(NodePath.join(root, MERGING));
    const ran = await removing(root);
    assert.strictEqual(ran.code, 0, ran.line);
    const visible = NodePath.join(root, VISIBLE);
    if (NodeFS.lstatSync(visible).isDirectory()) NodeFS.chmodSync(visible, 0o700);
    assert.deepStrictEqual(tree(root), { [VISIBLE]: shown });
  });

  it("shows it under a fresh name when something already took its name", async () => {
    const root = NodePath.join(scratch(), "v");
    put(root, "gone", "gone");
    put(root, VISIBLE, "a server's own file");
    put(root, `${MERGING}/f`, "old f");
    const ran = await removing(root);
    assert.strictEqual(ran.code, 0, ran.line);
    const [kept] = NodeFS.readdirSync(root).filter((name) => name.startsWith(`${VISIBLE}-`));
    assert.deepStrictEqual(tree(root), {
      [VISIBLE]: "a server's own file",
      [`${kept}`]: "/",
      [`${kept}/f`]: "old f",
    });
  });

  it("leaves one it cannot rename, says why, and does its work", async () => {
    const root = NodePath.join(scratch(), "v");
    put(root, "gone", "gone");
    const long = `.alloco-merge-${"x".repeat(240)}`;
    put(root, `${long}/f`, "old f");
    const said: Array<string> = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((text) => {
      said.push(String(text));
      return true;
    });
    const ran = await removing(root).finally(() => stderr.mockRestore());
    assert.strictEqual(ran.code, 0, ran.line);
    assert.deepStrictEqual(said, [`${long} was left in place: name too long\n`]);
    assert.deepStrictEqual(tree(root), { [long]: "/", [`${long}/f`]: "old f" });
  });

  it("leaves names a server's managed files are under", () => {
    const root = NodePath.join(scratch(), "v");
    const kept = [".alloco-1.tmp", `${MERGING}/f`];
    for (const path of kept) put(root, path, "managed");
    put(root, ".alloco-2.tmp", "half a save");
    const pinned = Root.open(root);
    sweep(pinned, kept);
    pinned.close();
    assert.deepStrictEqual(tree(root), {
      ".alloco-1.tmp": "managed",
      [MERGING]: "/",
      [`${MERGING}/f`]: "managed",
    });
  });
});

describe("An extraction", () => {
  const jobIn = (volume: string) => ({
    volume,
    archive: "a.tar",
    into: "out",
    staging: STAGING,
    room: null,
    shared: false,
    exclude: [],
    replace: true,
  });

  const replacing = async () => {
    const root = NodePath.join(scratch(), "v");
    put(root, "out/f", "old f");
    put(root, "a.tar", await tarOf({ name: "f", content: "new f" }));
    return root;
  };

  it("makes the merge's name durable before anything moves", async () => {
    const root = await replacing();
    const seen: Array<unknown> = [];
    const sync = vi.spyOn(durable, "sync").mockImplementation((fd) => {
      const { [MERGING]: merging, [STAGING]: staging, "out/f": f } = tree(root);
      seen.push({ merging, staging, f });
      NodeFS.fsyncSync(fd);
    });
    await extract(jobIn(root)).finally(() => sync.mockRestore());
    assert.deepStrictEqual(seen, [{ merging: "/", staging: undefined, f: "old f" }]);
    assert.strictEqual(tree(root)["out/f"], "new f");
  });

  it("moves nothing when that name cannot be made durable", async () => {
    const root = await replacing();
    const before = tree(root);
    const sync = vi.spyOn(durable, "sync").mockImplementation(() => {
      throw Object.assign(new Error("EIO: fsync"), { code: "EIO", errno: -5 });
    });
    const ran = await runJob("extract", jobIn(root)).finally(() => sync.mockRestore());
    assert.strictEqual(ran.result["status"], "failed");
    assert.deepStrictEqual(tree(root), before);
  });

  it("refuses a locked destination (unprivileged)", UNPRIVILEGED, async () => {
    const root = await replacing();
    put(root, "gone", "gone");
    NodeFS.chmodSync(NodePath.join(root, "out"), 0);
    const ran = await runJob("extract", jobIn(root));
    assert.strictEqual(ran.result["status"], "refused");
    assert.strictEqual((await removing(root)).code, 0);
    NodeFS.chmodSync(NodePath.join(root, "out"), 0o700);
    assert.strictEqual(tree(root)["out/f"], "old f");
  });
});

describe("alloco's names at a volume's root", () => {
  it.each([false, true])(
    "refuse an archive entry or a compression target, replace %s",
    async (replace) => {
      const root = NodePath.join(scratch(), "v");
      put(root, "a.tar", await tarOf({ name: ".alloco-merge-x", content: "x" }));
      put(root, "src/f", "f");
      const refusal = (job: Promise<unknown>) =>
        job.then(
          () => "landed",
          (error: unknown) => String(error),
        );
      const extracted = await refusal(
        extract({
          volume: root,
          archive: "a.tar",
          into: "",
          staging: STAGING,
          room: null,
          shared: false,
          exclude: [],
          replace,
        }),
      );
      const packed = await refusal(
        compress({
          volume: root,
          sources: ["src"],
          archive: ".alloco-x.tar",
          format: "tar",
          maxBytes: null,
          exclude: [],
          replace,
        }),
      );
      assert.include(extracted, "reserved for alloco");
      assert.include(packed, "reserved for alloco");
      assert.deepStrictEqual(NodeFS.readdirSync(root).toSorted(), ["a.tar", "src"]);
    },
  );
});
