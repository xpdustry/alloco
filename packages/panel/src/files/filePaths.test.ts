import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";

import {
  crumbsOf,
  isWritable,
  joinPath,
  movesInto,
  newNameProblem,
  volumeAt,
} from "./filePaths.ts";

const mount = (target: string, volume: string, readOnly = false) => ({
  target,
  volumeId: Ids.VolumeId.make(volume),
  volumeName: volume,
  readOnly,
});

const MOUNTS = [
  mount("/data", "vol_aaaaaa"),
  mount("/data/plugins", "vol_bbbbbb"),
  mount("/shared", "vol_cccccc", true),
];

describe("filePaths", () => {
  it("joins paths and names every folder on the way", () => {
    assert.strictEqual(joinPath("/", "a"), "/a");
    assert.strictEqual(joinPath("/data", "a"), "/data/a");
    assert.deepStrictEqual(crumbsOf("/data", "/data/logs/old"), [
      { name: "logs", path: "/data/logs" },
      { name: "old", path: "/data/logs/old" },
    ]);
    assert.isEmpty(crumbsOf("/data", "/data"));
  });

  it("finds the innermost volume", () => {
    assert.strictEqual(volumeAt(MOUNTS, "/data/plugins/a.jar"), "vol_bbbbbb");
    assert.strictEqual(volumeAt(MOUNTS, "/data/plugins-old"), "vol_aaaaaa");
    assert.isNull(volumeAt(MOUNTS, "/etc"));
    assert.isFalse(isWritable(MOUNTS, "/shared/a"));
    assert.isFalse(isWritable(MOUNTS, "/etc/a"));
  });

  it("explains why a name is refused", () => {
    const taken = [{ name: "logs" }];
    assert.isNull(newNameProblem("ops.json", taken));
    assert.strictEqual(newNameProblem("  ", taken), "Enter a name.");
    assert.strictEqual(newNameProblem("a/b", taken), "Name cannot contain a slash.");
    assert.strictEqual(newNameProblem("..", taken), "Name cannot be . or ..");
    assert.include(newNameProblem("logs ", taken), "already exists");
  });

  it("moves only what the node accepts", () => {
    assert.deepStrictEqual(movesInto(MOUNTS, ["/data/a.txt", "/data/old/b.txt"], "/data/old"), [
      { from: "/data/a.txt", to: "/data/old/a.txt" },
    ]);
    assert.isNull(movesInto(MOUNTS, ["/data/a.txt"], "/data"));
    assert.isNull(movesInto(MOUNTS, ["/data/logs"], "/data/logs/old"));
    assert.isNotNull(movesInto(MOUNTS, ["/data/logs"], "/data/logs-old"));
    assert.isNull(movesInto(MOUNTS, ["/data/a.jar"], "/data/plugins"));
    assert.isNull(movesInto(MOUNTS, ["/data/plugins"], "/data/old"));
    assert.isNull(movesInto(MOUNTS, ["/shared/a"], "/shared/old"));
  });
});
