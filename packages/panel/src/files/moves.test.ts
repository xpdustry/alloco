import { describe, expect, it } from "vitest";

import { movesInto, undoOf, within } from "./moves.ts";

const MOUNTS = [
  { target: "/data", volumeId: "vol_world", readOnly: false },
  { target: "/data/plugins", volumeId: "vol_plugins", readOnly: false },
  { target: "/shared", volumeId: "vol_shared", readOnly: true },
];
const into = (paths: ReadonlyArray<string>, directory: string) =>
  movesInto(MOUNTS, paths, directory);

describe("movesInto", () => {
  it("renames each path into the folder, and back", () => {
    const moves = into(["/data/a.txt", "/data/logs/b.txt"], "/data/old");
    expect(moves).toEqual([
      { from: "/data/a.txt", to: "/data/old/a.txt" },
      { from: "/data/logs/b.txt", to: "/data/old/b.txt" },
    ]);
    expect(undoOf(moves ?? [])[0]).toEqual({ from: "/data/old/a.txt", to: "/data/a.txt" });
  });

  it("leaves out what is already there", () => {
    expect(into(["/data/a.txt", "/data/logs/b.txt"], "/data")).toEqual([
      { from: "/data/logs/b.txt", to: "/data/b.txt" },
    ]);
    expect(into(["/data/a.txt"], "/data")).toBeNull();
  });

  it("refuses a folder into itself, but not into one sharing its prefix", () => {
    expect(into(["/data/logs"], "/data/logs")).toBeNull();
    expect(into(["/data/logs"], "/data/logs/old")).toBeNull();
    expect(into(["/data/logs"], "/data/logs-old")).not.toBeNull();
  });

  it("refuses another volume, a read-only one, a volume itself, and anywhere off the volumes", () => {
    expect(into(["/data/a.jar"], "/data/plugins")).toBeNull();
    expect(into(["/data/plugins"], "/data/old")).toBeNull();
    expect(into(["/shared/a.txt"], "/shared/old")).toBeNull();
    expect(into(["/data/a.txt"], "/etc")).toBeNull();
  });
});

describe("within", () => {
  it("finds the open path among what would move", () => {
    expect(within(["/data/logs"], "/data/logs/a.txt")).toBe(true);
    expect(within(["/data/logs"], "/data/logs-old")).toBe(false);
  });
});
