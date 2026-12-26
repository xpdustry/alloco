import { assert, it } from "@effect/vitest";

import { isSame } from "./VolumeRoots.ts";

it("tells two disks and the mount point below them apart", () => {
  const disk = { inode: "2", born: "10", fsid: "a" };
  assert.isTrue(isSame(disk, { ...disk }));
  assert.isFalse(isSame(disk, { ...disk, fsid: "b" }), "ext4 formatted in the same second");
  assert.isFalse(isSame(disk, { ...disk, born: "11" }));
  assert.isFalse(isSame(disk, { ...disk, inode: "77" }), "the mount point below it");
});
