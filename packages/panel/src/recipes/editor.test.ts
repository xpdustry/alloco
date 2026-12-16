import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { seenIn } from "../api/seen.ts";
import {
  baseOf,
  copyYamlOf,
  creationOf,
  editYaml,
  isBehind,
  parseShareGroups,
  previousOf,
  revertOf,
  savedEdit,
  shareGroupsText,
  shortHash,
  yamlOf,
  yamlProblemOf,
  yamlUpdateOf,
} from "./editor.ts";

const revisionOf = (number: number, yaml: string): Schemas["RecipeRevision"] => ({
  id: `rcv_${number}`,
  recipeId: "rcp_1",
  number,
  yaml,
  hash: `sha256:${String(number).repeat(64)}`,
  createdAt: "2026-11-23T00:00:00.000Z",
});

const recipeAt = (revision: number, latest: number, yaml: string): Schemas["Recipe"] => ({
  id: "rcp_1",
  slug: "paper",
  name: "Paper",
  shareGroups: [],
  builtIn: false,
  revision,
  createdAt: "2026-11-23T00:00:00.000Z",
  latestRevision: revisionOf(latest, yaml),
});

describe("recipe YAML editor", () => {
  it("follows the latest YAML while untouched, and is clean again once typed back", () => {
    const fresh = recipeAt(3, 2, "old: true");
    expect(yamlOf(null, fresh)).toBe("old: true");
    const edit = editYaml(null, fresh, "new: true");
    expect(yamlOf(edit, recipeAt(4, 3, "theirs: true"))).toBe("new: true");
    expect(editYaml(edit, fresh, "old: true")).toBeNull();
  });

  it("saves over a rename, but pins its revision once the YAML moved on", () => {
    const start = recipeAt(3, 2, "old: true");
    const edit = editYaml(null, start, "new: true");
    if (edit === null) throw new Error("expected an edit");
    const renamed = recipeAt(4, 2, "old: true");
    expect(isBehind(edit, renamed)).toBe(false);
    expect(yamlUpdateOf(edit, renamed)).toEqual({ yaml: "new: true", revision: 4 });
    const newer = recipeAt(5, 3, "theirs: true");
    expect(isBehind(edit, newer)).toBe(true);
    expect(yamlUpdateOf(edit, newer)).toEqual({ yaml: "new: true", revision: 3 });
    expect(editYaml(edit, newer, "theirs: true")).toEqual({ base: start, yaml: "theirs: true" });
  });

  it("keeps text typed while a save was in flight, against what was saved", () => {
    const start = recipeAt(3, 2, "old: true");
    const sent = editYaml(null, start, "new: true");
    if (sent === null) throw new Error("expected an edit");
    const saved = recipeAt(4, 3, "new: true");
    expect(savedEdit(sent, "new: true", saved)).toBeNull();
    expect(savedEdit(null, "new: true", saved)).toBeNull();
    const typing = editYaml(sent, start, "new: true\nmore: true");
    const kept = savedEdit(typing, "new: true", saved);
    expect(kept).toEqual({ base: saved, yaml: "new: true\nmore: true" });
    expect(isBehind(kept, start)).toBe(false);
    expect(isBehind(kept, saved)).toBe(false);
    if (kept === null) throw new Error("expected the newer text kept");
    expect(yamlUpdateOf(kept, start)).toEqual({ yaml: "new: true\nmore: true", revision: 4 });
    expect(yamlUpdateOf(kept, saved)).toEqual({ yaml: "new: true\nmore: true", revision: 4 });
    expect(isBehind(kept, recipeAt(5, 4, "theirs: true"))).toBe(true);
  });

  it("refuses empty, oversized and tab-indented YAML before the node does", () => {
    expect(yamlProblemOf("image: one\nports:\n  - 25565\n")).toBeNull();
    expect(yamlProblemOf("  \n")).toBe("Recipe YAML cannot be empty.");
    expect(yamlProblemOf("a".repeat(262_145))).toBe("Recipe YAML must be 256 KiB or smaller.");
    expect(yamlProblemOf("ports:\n\t- 25565\n")).toBe(
      "Line 2 uses a tab for indentation. YAML requires spaces.",
    );
    expect(yamlProblemOf("motd: 'a\tb'\n")).toBeNull();
  });
});

describe("recipe imports and copies", () => {
  it("uses the parsed name and slug and preserves the exact file", () => {
    const yaml = "# example\r\nname: 'Saves: West'\r\nslug: west\r\n";
    expect(creationOf(yaml)).toEqual({ name: "Saves: West", slug: "west", yaml });
    expect(creationOf(yaml, "west")).toContain("new slug");
    expect(creationOf("slug: UP\nname: Test")).toContain("lowercase");
    expect(creationOf("slug: a\nslug: b")).toContain("unique");
    expect(creationOf("slug: a\n---\nname: b")).toContain("single YAML document");
    expect(creationOf("é".repeat(131073))).toContain("256 KiB");
    expect(yamlProblemOf("script: |\n  cat <<-END\n  \tmessage\n  \tEND\n")).toBeNull();
  });

  it("copies the current display name while preserving scripts and comments", () => {
    const source = recipeAt(3, 2, "name: Old # keep\nslug: paper\nscript: |\n  name: Old\n");
    const copy = copyYamlOf(source);
    expect(copy).toBe('name: "Paper copy" # keep\nslug: paper-copy\nscript: |\n  name: Old\n');
    expect(creationOf(copy, source.slug)).toMatchObject({ name: "Paper copy", slug: "paper-copy" });
    expect(yamlProblemOf(copy, source)).toContain("Duplicate");
  });
});

describe("recipe revisions", () => {
  const revisions = [revisionOf(3, "c"), revisionOf(2, "b"), revisionOf(1, "a")];

  it("shortens a hash past its algorithm", () => {
    expect(shortHash(`sha256:${"ab".repeat(32)}`)).toBe("abababababab");
  });

  it("compares a revision with the latest or the one before it", () => {
    const [latest, middle, first] = revisions;
    if (latest === undefined || middle === undefined || first === undefined) throw new Error();
    expect(previousOf(revisions, 3)).toBe(middle);
    expect(previousOf(revisions, 1)).toBeUndefined();
    expect(baseOf(revisions, first, latest, "latest")).toBe(latest);
    expect(baseOf(revisions, middle, latest, "previous")).toBe(first);
  });
});

describe("recipe revert", () => {
  it("sends the recipe revision pinned as the dialog opened, never a fresher one", () => {
    const pinned = recipeAt(3, 2, "b");
    expect(revertOf(revisionOf(1, "a"), seenIn(pinned))).toEqual({ yaml: "a", revision: 3 });
  });
});

describe("recipe share groups", () => {
  it("reads one name:gid a line and writes them back alike", () => {
    const parsed = parseShareGroups("games:1000\n\n  backups : 1001 \n");
    expect(parsed).toEqual({
      groups: [
        { name: "games", gid: 1000 },
        { name: "backups", gid: 1001 },
      ],
    });
    if ("groups" in parsed) expect(shareGroupsText(parsed.groups)).toBe("games:1000\nbackups:1001");
  });

  it("says which line is not a group", () => {
    expect(parseShareGroups("games:1000\ngames")).toEqual({
      problem: "Line 2: use name:gid format with a GID of 1 or higher.",
    });
    expect(parseShareGroups("root:0")).toHaveProperty("problem");
  });
});
