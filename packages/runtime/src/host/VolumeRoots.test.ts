import { assert, it } from "@effect/vitest";

import * as VolumeRoots from "./VolumeRoots.ts";

it("counts only what both kernels could tell as a difference", () => {
  const disk = { inode: "2", born: "10", uuid: "a" };
  assert.isTrue(VolumeRoots.isSame(disk, { ...disk }));
  assert.isTrue(VolumeRoots.isSame({ inode: "2", born: "10" }, disk), "a newer kernel says more");
  assert.isTrue(VolumeRoots.isSame({ inode: "2", fsid: "x" }, disk), "nothing both know differs");
  assert.isFalse(VolumeRoots.isSame(disk, { ...disk, uuid: "b" }), "formatted in the same second");
  assert.isFalse(VolumeRoots.isSame(disk, { ...disk, born: "11" }));
  assert.isFalse(VolumeRoots.isSame(disk, { ...disk, inode: "77" }), "the mount point below it");
  assert.isFalse(VolumeRoots.isTelling({ inode: "2" }));
});
