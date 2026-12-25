import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { assert, describe, it } from "@effect/vitest";

import { seed } from "./Seed.ts";
import { modeOf, put, scratch, tree } from "./TestTrees.ts";
import type { SeedJob } from "./WorkerJobs.ts";
import { DiskFull, Refused } from "./WorkerRefusals.ts";

const owner = { uid: NodeProcess.getuid?.() ?? 0, gid: NodeProcess.getgid?.() ?? 0 };
const ROOM = { bytes: 1 << 30, inodes: null, blockBytes: 4096 };

/** An image holding a seed directory at /srv/data, with a symlink to it at /datalink. */
const image = () => {
  const root = NodePath.join(scratch(), "image");
  put(root, "srv/data/config.yml", "motd: hi");
  put(root, "srv/data/plugins/a.jar", "jar");
  NodeFS.chmodSync(NodePath.join(root, "srv/data/plugins/a.jar"), 0o4755);
  NodeFS.symlinkSync("/srv/data", NodePath.join(root, "datalink"));
  return root;
};

const fresh = () => {
  const volume = NodePath.join(scratch(), "v");
  NodeFS.mkdirSync(volume);
  return volume;
};

const seedOf = (img: string, path: string, volume: string, extra: Partial<SeedJob> = {}) =>
  seed({ image: img, path, volume, optional: false, room: ROOM, owner, ...extra });

const failureOf = (seeding: Promise<unknown>) =>
  seeding.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("Seed", () => {
  it("copies the seed directory to its owner, setuid dropped", async () => {
    const volume = fresh();
    const fields = await seedOf(image(), "/srv/data", volume);
    assert.deepInclude(fields, { seeded: true });
    assert.deepStrictEqual(tree(volume), {
      "config.yml": "motd: hi",
      plugins: "/",
      "plugins/a.jar": "jar",
    });
    assert.strictEqual(modeOf(NodePath.join(volume, "plugins/a.jar")), 0o755);
  });

  it("seeds nothing, successfully, when an optional path is not in the image", async () => {
    assert.deepStrictEqual(await seedOf(image(), "/missing", fresh(), { optional: true }), {
      seeded: false,
    });
  });

  it.each([
    ["/missing", "is not in the image"],
    ["/srv/data/config.yml", "is not a directory"],
    ["/srv/data/config.yml/x", "is not in the image"],
    ["/loop/data", "loop"],
  ])("refuses the seed path %s", async (path, reason) => {
    const img = image();
    NodeFS.symlinkSync("loop", NodePath.join(img, "loop"));
    const error = await failureOf(seedOf(img, path, fresh()));
    assert.instanceOf(error, Refused);
    assert.include(error instanceof Refused ? error.detail : "", reason);
  });

  it.each(["/datalink", "/srv/../srv/data", "/usr/up/srv/data", "/abs/../srv/data"])(
    "finds %s as the image's own processes would, never outside it",
    async (path) => {
      const img = image();
      NodeFS.mkdirSync(NodePath.join(img, "usr"));
      NodeFS.symlinkSync("../../../../../..", NodePath.join(img, "usr/up"));
      NodeFS.symlinkSync("/usr", NodePath.join(img, "abs"));
      put(NodePath.dirname(img), "srv/data/host-only", "");
      const volume = fresh();
      assert.deepInclude(await seedOf(img, path, volume), { seeded: true });
      assert.property(tree(volume), "config.yml");
      assert.notProperty(tree(volume), "host-only");
    },
  );

  it("keeps the image's symlinks as they are", async () => {
    const img = image();
    NodeFS.symlinkSync("../../etc/passwd", NodePath.join(img, "srv/data/escape"));
    NodeFS.symlinkSync("/usr/local/bin/python3", NodePath.join(img, "srv/data/python"));
    const volume = fresh();
    await seedOf(img, "/srv/data", volume);
    assert.deepInclude(tree(volume), {
      escape: "-> ../../etc/passwd",
      python: "-> /usr/local/bin/python3",
    });
  });

  it.each([
    ["bytes", { ...ROOM, bytes: 4096 }],
    ["inodes", { ...ROOM, inodes: 2 }],
  ])(
    "checks the whole seed against the room's %s before emptying the volume",
    async (_name, room) => {
      const volume = fresh();
      put(volume, "kept", "");
      const error = await failureOf(seedOf(image(), "/srv/data", volume, { room }));
      assert.instanceOf(error, DiskFull);
      assert.deepStrictEqual(tree(volume), { kept: "" });
    },
  );
});
