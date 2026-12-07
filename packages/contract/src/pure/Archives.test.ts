import { describe, expect, it } from "vitest";

import * as Archives from "./Archives.ts";

describe("Archives", () => {
  it("packs each format its suffixes name, in any case, and no bzip2", () => {
    expect(Archives.formatOf("world.TGZ")).toBe("tar.gz");
    expect(Archives.formatOf("world.tar.xz")).toBe("tar.xz");
    expect(Archives.formatOf("world.tzst")).toBe("tar.zst");
    expect(Archives.formatOf("world.Zip")).toBe("zip");
    expect(Archives.formatOf("world.tar")).toBe("tar");
    expect(Archives.formatOf("world.tar.bz2")).toBeUndefined();
    expect(Archives.formatOf("world.rar")).toBeUndefined();
    expect(Archives.SUFFIXES).toEqual([".tar.gz", ".tar.xz", ".tar.zst", ".zip", ".tar"]);
  });

  it("unpacks what it packs, and bzip2", () => {
    expect(Archives.isArchive("world.tar.bz2")).toBe(true);
    expect(Archives.isArchive("world.TBZ2")).toBe(true);
    expect(Archives.isArchive("world.txz")).toBe(true);
    expect(Archives.isArchive("world.bz2")).toBe(false);
    expect(Archives.isArchive("notes.txt")).toBe(false);
  });
});
