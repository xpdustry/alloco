import { assert, describe, it } from "@effect/vitest";

import { mountsOf } from "./UpdateParts.ts";

const settings = (binds: ReadonlyArray<string>) => ({
  name: "alloco",
  env: {
    ALLOCO_DATA_DIR: "/data",
    ALLOCO_VOLUMES_DIR: "/srv/alloco/volumes",
    ALLOCO_MANAGED_DIR: "/run/alloco-managed",
    ALLOCO_BACKUPS_DIR: "/srv/alloco/backups",
  },
  binds,
  networkMode: "host",
});

describe("mountsOf", () => {
  it("requires legacy and custom managed directories to exist", () => {
    for (const dir of ["/srv/alloco/managed", "/custom"]) {
      const old = settings([`${dir}:${dir}`]);
      old.env.ALLOCO_MANAGED_DIR = dir;
      assert.deepStrictEqual(mountsOf(old).mounts, [{ source: dir, target: dir, readOnly: false }]);
    }
  });
  it("makes the durable directories of a launch.json fail closed, and leaves the rest bound", () => {
    const split = mountsOf(
      settings([
        "/srv/alloco/data:/data",
        "/srv/alloco/volumes:/srv/alloco/volumes:rw",
        "/srv/alloco/backups:/srv/alloco/backups:ro",
        "/run/alloco-managed:/run/alloco-managed",
        "/run/alloco:/run/alloco",
        "/var/lib/docker:/var/lib/docker:ro,rslave",
      ]),
    );
    assert.deepStrictEqual(split.mounts, [
      { source: "/srv/alloco/data", target: "/data", readOnly: false },
      { source: "/srv/alloco/volumes", target: "/srv/alloco/volumes", readOnly: false },
      { source: "/srv/alloco/backups", target: "/srv/alloco/backups", readOnly: true },
    ]);
    // The managed files are in memory: missing after a host restart, so a bind makes them again.
    assert.deepStrictEqual(split.binds, [
      "/run/alloco-managed:/run/alloco-managed",
      "/run/alloco:/run/alloco",
      "/var/lib/docker:/var/lib/docker:ro,rslave",
    ]);
  });

  it("keeps named volumes, other options, and binds no durable env names as binds", () => {
    const kept = [
      "alloco-data:/data",
      "/srv/alloco/volumes:/srv/alloco/volumes:z",
      "/srv/alloco/backups:/srv/alloco/backups:ro,rslave",
      "/srv/elsewhere:/srv/elsewhere",
    ];
    assert.deepStrictEqual(mountsOf(settings(kept)), { binds: kept, mounts: [] });
  });
});
