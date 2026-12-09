import { describe, expect, it } from "vitest";

import { linkedEntryOf, linkSearchOf, type SelectedEntry } from "./workspace.ts";

const mounts = [{ target: "/data" }, { target: "/config" }];
const none = new Map<string, SelectedEntry>();
const folder = (path: string): SelectedEntry => ({ path, folder: true, size: 0 });

describe("the Files tab's address", () => {
  it("names a folder as `path` and an open file as `file`", () => {
    expect(linkSearchOf({ path: "/data/world", folder: true })).toBe("?path=%2Fdata%2Fworld");
    expect(linkSearchOf({ path: "/data/eula.txt", folder: false })).toBe(
      "?file=%2Fdata%2Feula.txt",
    );
  });

  it("shows the folder it names, or the first mount when it names none it has", () => {
    expect(linkedEntryOf(mounts, { path: "/data/world/", file: null }, none)).toEqual(
      folder("/data/world"),
    );
    expect(linkedEntryOf(mounts, { path: null, file: null }, none)).toEqual(folder("/data"));
    expect(linkedEntryOf(mounts, { path: "/etc", file: null }, none)).toEqual(folder("/data"));
    expect(linkedEntryOf([], { path: null, file: null }, none)).toEqual(folder("/"));
  });

  it("opens a file this visit listed, and shows the folder of one it has not", () => {
    const eula: SelectedEntry = { path: "/data/eula.txt", folder: false, size: 9 };
    const listed = new Map([[eula.path, eula]]);
    expect(linkedEntryOf(mounts, { path: null, file: eula.path }, listed)).toBe(eula);
    expect(linkedEntryOf(mounts, { path: null, file: eula.path }, none)).toEqual(folder("/data"));
    expect(linkedEntryOf(mounts, { path: null, file: "/data/logs/latest.log" }, none)).toEqual(
      folder("/data/logs"),
    );
    expect(linkedEntryOf(mounts, { path: "/config", file: "/etc/passwd" }, none)).toEqual(
      folder("/config"),
    );
  });

  it("opens off-volume managed files and preserves trailing whitespace in paths", () => {
    expect(
      linkedEntryOf(mounts, { path: null, file: "/etc/game.cfg" }, none, ["/etc/game.cfg"]),
    ).toEqual({ path: "/etc/game.cfg", folder: false, size: 0 });
    expect(linkedEntryOf(mounts, { path: "/data/notes ", file: null }, none)).toEqual(
      folder("/data/notes "),
    );
  });
});
