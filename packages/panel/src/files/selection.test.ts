import { describe, expect, it } from "vitest";

import { flipped, relisted, uncompressible, undownloadable } from "./selection.ts";

const ORDER = ["a", "b", "c", "d"];
const flip = (names: ReadonlyArray<string>, name: string, anchor: string | null) =>
  [...flipped(new Set(names), ORDER, name, anchor)].toSorted();

describe("flipped", () => {
  it("picks and drops one entry", () => {
    expect(flip(["a"], "c", null)).toEqual(["a", "c"]);
    expect(flip(["a", "c"], "c", null)).toEqual(["a"]);
  });

  it("picks a range in either direction and keeps what was picked outside it", () => {
    expect(flip(["b"], "d", "b")).toEqual(["b", "c", "d"]);
    expect(flip(["a", "d"], "b", "d")).toEqual(["a", "b", "c", "d"]);
  });

  it("drops a range ending on a picked entry", () => {
    expect(flip(ORDER, "c", "b")).toEqual(["a", "d"]);
  });

  it("flips only the entry once the anchor left the list", () => {
    expect(flip([], "c", "gone")).toEqual(["c"]);
  });
});

describe("relisted", () => {
  const entry = (name: string, type: "file" | "directory" = "file", size = 1) => ({
    name,
    type,
    size,
    modifiedAt: "2026-12-15T10:00:00.000Z",
    mode: "0644",
  });
  const listing = (entries: ReadonlyArray<ReturnType<typeof entry>>, truncated = false) => ({
    path: "/data",
    entries: [...entries],
    truncated,
  });

  it("drops what is gone, unless the listing was cut short", () => {
    const picked = [entry("a"), entry("b")];
    expect(relisted(picked, listing([entry("a")])).entries).toEqual([entry("a")]);
    expect(relisted(picked, listing([entry("a")], true)).entries).toEqual(picked);
  });

  it("reports another type, not a file that grew", () => {
    expect(relisted([entry("a")], listing([entry("a", "file", 9)])).changed).toBe(false);
    expect(relisted([entry("a")], listing([entry("a", "directory")])).changed).toBe(true);
  });
});

describe("undownloadable", () => {
  it("accepts readable files only", () => {
    expect(undownloadable([{ type: "file" }, { type: "file", managed: "readable" }])).toBeNull();
    expect(undownloadable([{ type: "file" }, { type: "directory" }])).toContain("Compress");
    expect(undownloadable([{ type: "file", managed: "hidden" }])).toContain("cannot read");
  });
});

describe("uncompressible", () => {
  it("accepts plain files and folders only", () => {
    expect(uncompressible([{ type: "file" }, { type: "directory" }])).toBeNull();
    expect(uncompressible([{ type: "file" }, { type: "symlink" }])).toContain("Only files");
    expect(uncompressible([{ type: "file", managed: "readable" }])).toContain("managed");
  });
});
