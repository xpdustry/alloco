import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { archiveCheck, formatOf, replaceLabel, submitLabel } from "./archive.ts";

type Entry = Schemas["FileEntry"];

const entry = (name: string, type: Entry["type"], size = 12): Entry => ({
  name,
  type,
  size,
  mode: "0644",
  modifiedAt: "2026-11-23T10:00:00Z",
});

const archived = entry("world.tar.gz", "file", 2048);

const entries = [
  entry("world", "directory"),
  archived,
  entry("logs.zip", "directory"),
  entry("latest.tar", "symlink"),
];

const whole: Schemas["FileListing"] = { path: "/data", entries, truncated: false };
const cut: Schemas["FileListing"] = { ...whole, truncated: true };

describe("where a new archive lands", () => {
  it("accepts a name a whole listing shows free", () => {
    expect(archiveCheck("world", "world.zip", ["world"], whole)).toEqual({
      problem: null,
      replaces: null,
    });
  });

  it("refuses to write the archive over its own source", () => {
    expect(archiveCheck("world", "world.tar.gz", ["world.tar.gz"], whole).problem).toBe(
      "Archive cannot overwrite a file it contains. Choose another name.",
    );
  });

  it("names the file it would replace, so the person can agree to it", () => {
    const check = archiveCheck("world", "world.tar.gz", ["world"], whole);
    expect(check).toEqual({ problem: null, replaces: { kind: "file", entry: archived } });
    expect(replaceLabel({ kind: "file", entry: archived }, "world.tar.gz")).toBe(
      "Permanently replace existing world.tar.gz (2 KiB)",
    );
  });

  it("asks too when a truncated listing cannot show the name is free", () => {
    const check = archiveCheck("world", "world.zip", ["world"], cut);
    expect(check).toEqual({ problem: null, replaces: { kind: "unseen", why: "truncated" } });
    expect(replaceLabel({ kind: "unseen", why: "truncated" }, "world.zip")).toBe(
      "Replace world.zip if it already exists (not all folder items are listed)",
    );
  });

  it("asks too while the listing is not read", () => {
    expect(archiveCheck("world", "world.zip", ["world"], undefined)).toEqual({
      problem: null,
      replaces: { kind: "unseen", why: "unread" },
    });
  });

  it("still names a file a truncated listing does show", () => {
    expect(archiveCheck("world", "world.tar.gz", ["world"], cut).replaces).toEqual({
      kind: "file",
      entry: archived,
    });
  });

  it("never writes over a folder or a link", () => {
    expect(archiveCheck("logs", "logs.zip", ["world"], whole)).toMatchObject({
      problem: "A folder with this name already exists here. Choose another name.",
      replaces: null,
    });
    expect(archiveCheck("latest", "latest.tar", ["world"], cut).problem).toBe(
      "A symlink with this name already exists here. Choose another name.",
    );
  });

  it("checks the name before anything else", () => {
    expect(archiveCheck("a/b", "a/b.tar", ["world"], undefined)).toEqual({
      problem: "Name cannot contain a slash. Archives are created in the current folder.",
      replaces: null,
    });
  });
});

describe("the archive's format and submit button", () => {
  it("keeps a known suffix and falls back to .zip", () => {
    expect(formatOf(".zip")).toBe(".zip");
    expect(formatOf(".rar")).toBe(".zip");
  });

  it("says what submitting agrees to", () => {
    expect(submitLabel(null)).toBe("Compress");
    expect(submitLabel({ kind: "file", entry: archived })).toBe("Replace and compress");
    expect(submitLabel({ kind: "unseen", why: "unread" })).toBe("Compress anyway");
  });
});
