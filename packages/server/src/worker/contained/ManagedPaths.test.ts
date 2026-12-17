/**
 * The paths alloco writes managed files to stay out of what Files' archives carry and what its
 * extractions land, as they stay out of backups and restores: their bytes are configuration,
 * possibly secrets, and the next start writes them again anyway.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { compress } from "./Compress.ts";
import { extract } from "./Extract.ts";
import { put, scratch, tarOf, TEST_KEY, tree } from "./TestTrees.ts";

const MANAGED = "srv/cfg/server.properties";

const volume = () => {
  const root = NodePath.join(scratch(), "v");
  put(root, MANAGED, "rcon.password=hunter2\n");
  put(root, "srv/world/level.dat", "level");
  return root;
};

describe("Managed paths in Files' archives", () => {
  it("are left out of an archive", async () => {
    const root = volume();
    await compress(
      {
        volume: root,
        sources: ["srv"],
        archive: "srv.tar",
        format: "tar",
        maxBytes: null,
        exclude: [MANAGED],
        replace: true,
      },
      TEST_KEY,
    );
    assert.isFalse(NodeFS.readFileSync(NodePath.join(root, "srv.tar")).includes("hunter2"));
    NodeFS.mkdirSync(NodePath.join(root, "out"));
    await extract(
      {
        volume: root,
        archive: "srv.tar",
        into: "out",
        staging: ".alloco-extract-op",
        room: null,
        shared: false,
        exclude: [],
        replace: true,
      },
      TEST_KEY,
    );
    assert.deepStrictEqual(tree(NodePath.join(root, "out")), {
      srv: "/",
      "srv/cfg": "/",
      "srv/world": "/",
      "srv/world/level.dat": "level",
    });
  });

  it("do not reach a copy or a hard link a server made of one: it published those itself", async () => {
    const root = volume();
    NodeFS.linkSync(NodePath.join(root, MANAGED), NodePath.join(root, "srv/world/linked"));
    NodeFS.copyFileSync(NodePath.join(root, MANAGED), NodePath.join(root, "srv/world/copied"));
    await compress(
      {
        volume: root,
        sources: ["srv"],
        archive: "srv.tar",
        format: "tar",
        maxBytes: null,
        exclude: [MANAGED],
        replace: true,
      },
      TEST_KEY,
    );
    const packed = NodeFS.readFileSync(NodePath.join(root, "srv.tar")).toString("latin1");
    assert.strictEqual(packed.split("hunter2").length - 1, 2);
  });

  it("refuse to pack a managed file itself", async () => {
    const root = volume();
    const packing = compress(
      {
        volume: root,
        sources: [MANAGED],
        archive: "cfg.zip",
        format: "zip",
        maxBytes: null,
        exclude: [MANAGED],
        replace: true,
      },
      TEST_KEY,
    );
    await packing.then(
      () => assert.fail("packed a managed file"),
      (error: unknown) => assert.include(String(error), "managed files are excluded from archives"),
    );
  });

  it("keep what they hold when an archive lands over them, as does a file above one", async () => {
    const root = volume();
    const archive = await tarOf(
      { name: "cfg/server.properties", content: "rcon.password=from-the-archive\n" },
      { name: "world/level.dat", content: "new level" },
      { name: "plugins/x.yml", content: "kept out" },
    );
    NodeFS.writeFileSync(NodePath.join(root, "in.tar"), archive);
    await extract(
      {
        volume: root,
        archive: "in.tar",
        into: "srv",
        staging: ".alloco-extract-op",
        room: null,
        shared: false,
        // `plugins/x.yml/config` is managed but not rendered yet: a file at `plugins/x.yml` would
        // stop the next start from writing it.
        exclude: [MANAGED, "srv/plugins/x.yml/config"],
        replace: true,
      },
      TEST_KEY,
    );
    assert.strictEqual(
      NodeFS.readFileSync(NodePath.join(root, MANAGED), "utf8"),
      "rcon.password=hunter2\n",
    );
    assert.strictEqual(
      NodeFS.readFileSync(NodePath.join(root, "srv/world/level.dat"), "utf8"),
      "new level",
    );
    assert.isFalse(NodeFS.existsSync(NodePath.join(root, "srv/plugins/x.yml")));
    assert.deepStrictEqual(
      NodeFS.readdirSync(root).filter((name) => name.startsWith(".alloco-")),
      [],
    );
  });
});
