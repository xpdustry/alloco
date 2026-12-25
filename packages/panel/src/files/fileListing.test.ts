import type { Files } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { checkArchiveName, submitLabel } from "./archiveNaming.ts";
import {
  filterEntries,
  isSameEntry,
  nextSort,
  relist,
  sortEntries,
  type SortKey,
  toggleSelected,
  whyNotCompressible,
  whyNotDownloadable,
} from "./fileListing.ts";
import { parsePatchEntries, patchFormatOf, printPatchEntries } from "./keyPatchEntries.ts";

const entry = (
  name: string,
  {
    type = "file",
    size = 1,
    at = 0,
    managed,
  }: {
    readonly type?: Files.FileEntry["type"];
    readonly size?: number;
    readonly at?: number;
    readonly managed?: "readable" | "hidden";
  } = {},
): Files.FileEntry => ({
  name,
  type,
  size,
  modifiedAt: DateTime.makeUnsafe(at),
  mode: "0644",
  ...(managed === undefined ? {} : { managed }),
});

const namesOf = (entries: ReadonlyArray<Files.FileEntry>) => entries.map(({ name }) => name);

const FOLDER = [
  entry("b.log", { size: 5, at: 1 }),
  entry("a.jar", { size: 9, at: 3 }),
  entry("world", { type: "directory" }),
  entry(".cache", { type: "directory" }),
];

const listing = (entries: ReadonlyArray<Files.FileEntry>, truncated = false) => ({
  path: "/data",
  entries,
  truncated,
});

describe("fileListing", () => {
  it("opens with folders first, then sorts every item by the chosen column", () => {
    assert.deepStrictEqual(namesOf(sortEntries(FOLDER, null)), [
      ".cache",
      "world",
      "a.jar",
      "b.log",
    ]);
    const sorted = (by: SortKey, descending: boolean) =>
      namesOf(sortEntries(FOLDER, { by, descending }));
    assert.deepStrictEqual(sorted("name", true), ["world", "b.log", "a.jar", ".cache"]);
    assert.deepStrictEqual(sorted("modified", true).slice(0, 2), ["a.jar", "b.log"]);
    assert.deepStrictEqual(sorted("size", false), ["b.log", "a.jar", ".cache", "world"]);
    assert.deepStrictEqual(sorted("size", true), ["a.jar", "b.log", ".cache", "world"]);
  });

  it("sorts up, then down, then returns to the first order", () => {
    const up = nextSort(null, "size");
    const down = nextSort(up, "size");
    assert.deepStrictEqual(
      [up, down, nextSort(down, "size")],
      [{ by: "size", descending: false }, { by: "size", descending: true }, null],
    );
    assert.deepStrictEqual(nextSort(down, "name"), { by: "name", descending: false });
  });

  it("filters by name and counts what stays hidden", () => {
    const all = filterEntries(FOLDER, { filter: "", dotted: false });
    assert.strictEqual(all.hidden, 1);
    assert.lengthOf(all.shown, 3);
    const found = filterEntries(FOLDER, { filter: " JAR", dotted: true });
    assert.deepStrictEqual(namesOf(found.shown), ["a.jar"]);
  });

  it("selects and clears a range from the last row pressed", () => {
    const order = ["a", "b", "c", "d"];
    const one = toggleSelected([], order, { name: "b", anchor: null });
    assert.deepStrictEqual(one, ["b"]);
    const three = toggleSelected(one, order, { name: "d", anchor: "b" });
    assert.sameMembers([...three], ["b", "c", "d"]);
    assert.deepStrictEqual(toggleSelected(three, order, { name: "c", anchor: "d" }), ["b"]);
  });

  it("explains what cannot be downloaded or compressed", () => {
    assert.isNull(whyNotDownloadable([entry("a")]));
    assert.include(whyNotDownloadable([entry("a", { type: "directory" })]), "Only files");
    assert.include(whyNotDownloadable([entry("a", { managed: "hidden" })]), "cannot read");
    assert.include(whyNotCompressible([entry("a", { type: "symlink" })]), "Only files and folders");
    assert.include(whyNotCompressible([entry("a", { managed: "readable" })]), "managed file");
  });

  it("notices when a selected name now holds something else", () => {
    const picked = [entry("a"), entry("gone")];
    const now = relist(picked, listing([entry("a", { type: "directory" })]));
    assert.isTrue(now.changed);
    assert.deepStrictEqual(namesOf(now.entries), ["a"]);
    assert.lengthOf(relist(picked, listing([], true)).entries, 2);
    assert.isTrue(isSameEntry(entry("a"), entry("a")));
    assert.isFalse(isSameEntry(entry("a"), entry("a", { size: 2 })));
  });
});

describe("archiveNaming", () => {
  const check = (name: string, truncated = false) =>
    checkArchiveName(
      name,
      ".zip",
      ["plugins.zip"],
      listing(
        [entry("old.zip", { size: 2048 }), entry("dir.zip", { type: "directory" })],
        truncated,
      ),
    );

  it("refuses names it cannot write and asks before replacing a file", () => {
    assert.deepStrictEqual(check("new"), { problem: null, replaces: null });
    assert.strictEqual(check("").problem, "Enter an archive name.");
    assert.include(check("plugins").problem, "overwrite a file it contains");
    assert.include(check("dir").problem, "A folder with this name");
    assert.strictEqual(submitLabel(check("old").replaces), "Replace and compress");
    assert.strictEqual(submitLabel(check("new", true).replaces), "Compress anyway");
  });
});

describe("keyPatchEntries", () => {
  it("reads one key per line and prints it back", () => {
    const entries = parsePatchEntries("max-players = 20\n\nonline-mode=true\n# note\nmotd = a = b");
    assert.deepStrictEqual(entries, [
      { key: "max-players", value: 20 },
      { key: "online-mode", value: true },
      { key: "motd", value: "a = b" },
    ]);
    assert.deepStrictEqual(parsePatchEntries(printPatchEntries(entries)), entries);
  });

  it("chooses the format from the extension", () => {
    assert.strictEqual(patchFormatOf("/data/Config.YML"), "yaml");
    assert.strictEqual(patchFormatOf("/data/server.properties"), "properties");
    assert.strictEqual(patchFormatOf("/data/noext"), "properties");
  });
});
