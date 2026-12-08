import { assert, describe, it } from "@effect/vitest";

import { mountsOf } from "./UpdateParts.ts";

const settings = (binds: ReadonlyArray<string>) => ({
  name: "alloco",
  env: {
    ALLOCO_DATA_DIR: "/data",
    ALLOCO_VOLUMES_DIR: "/srv/alloco/volumes",
    ALLOCO_MANAGED_DIR: "/srv/alloco/managed",
    ALLOCO_BACKUPS_DIR: "/srv/alloco/backups",
  },
  binds,
  networkMode: "host",
});

describe("mountsOf", () => {
  it("makes the durable directories of a launch.json fail closed, and leaves the rest bound", () => {
    const split = mountsOf(
      settings([
        "/srv/alloco/data:/data",
        "/srv/alloco/volumes:/srv/alloco/volumes:rw",
        "/srv/alloco/managed:/srv/alloco/managed",
        "/srv/alloco/backups:/srv/alloco/backups:ro",
        "/run/alloco:/run/alloco",
        "/var/lib/docker:/var/lib/docker:ro,rslave",
      ]),
    );
    assert.deepStrictEqual(split.mounts, [
      { source: "/srv/alloco/data", target: "/data", readOnly: false },
      { source: "/srv/alloco/volumes", target: "/srv/alloco/volumes", readOnly: false },
      { source: "/srv/alloco/managed", target: "/srv/alloco/managed", readOnly: false },
      { source: "/srv/alloco/backups", target: "/srv/alloco/backups", readOnly: true },
    ]);
    assert.deepStrictEqual(split.binds, [
      "/run/alloco:/run/alloco",
      "/var/lib/docker:/var/lib/docker:ro,rslave",
    ]);
  });

  it("keeps named volumes, other options, and binds no durable env names as binds", () => {
    const kept = [
      "alloco-data:/data",
      "/srv/alloco/volumes:/srv/alloco/volumes:z",
      "/srv/alloco/managed:/srv/alloco/managed:ro,rslave",
      "/srv/elsewhere:/srv/elsewhere",
    ];
    assert.deepStrictEqual(mountsOf(settings(kept)), { binds: kept, mounts: [] });
  });
});
