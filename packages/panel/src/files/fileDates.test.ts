import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { splitFileName } from "../ui/FileName.ts";
import { shortDate } from "./fileDates.ts";
import { glyphOf } from "./fileGlyphs.ts";

const NOW = Date.UTC(2026, 11, 24, 12);
const at = (iso: string) => shortDate(DateTime.makeUnsafe(iso), NOW);

describe("shortDate", () => {
  it("counts back through the last week, then shows the date", () => {
    assert.strictEqual(at("2026-12-24T11:59:40Z"), "just now");
    assert.strictEqual(at("2026-12-24T09:00:00Z"), "3 hr ago");
    assert.strictEqual(at("2026-12-23T12:00:00Z"), "yesterday");
    assert.strictEqual(at("2026-12-03T12:00:00Z"), "3 Dec");
    assert.strictEqual(at("2025-12-03T12:00:00Z"), "3 Dec 2025");
  });
});

describe("fileGlyphs", () => {
  it("recognises files by name and extension", () => {
    const file = (name: string) => glyphOf({ type: "file", name });
    assert.deepStrictEqual(
      [file("server.JAR"), file("Dockerfile"), file(".env.local"), file("LICENSE")],
      ["archive", "code", "config", "file"],
    );
    assert.strictEqual(glyphOf({ type: "directory", name: "x.jar" }), "folder");
  });

  it("keeps the extension of a long name apart", () => {
    const split = (name: string) => splitFileName(name);
    assert.deepStrictEqual(split("a-very-long-world-backup.tar.gz"), [
      "a-very-long-world-backup",
      ".tar.gz",
    ]);
    assert.deepStrictEqual(split("short.txt"), ["short.txt", ""]);
  });
});
