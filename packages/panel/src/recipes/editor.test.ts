import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { seenIn } from "../api/seen.ts";
import { draftOf } from "./draft.ts";
import {
  baseOf,
  copyYamlOf,
  creationOf,
  editYaml,
  isBehind,
  previousOf,
  revertOf,
  savedEdit,
  shareGroupRows,
  shareGroupsIn,
  splitShareGroups,
  shortHash,
  slugProblemOf,
  yamlUpdateOf,
  type YamlEdit,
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

const edit = (base: YamlEdit, fresh: Schemas["Recipe"], text: string) =>
  editYaml(base, fresh, draftOf(text));
const textOf = (current: YamlEdit) => current && { base: current.base, yaml: current.draft.text };

describe("recipe editor", () => {
  it("is clean again once the latest YAML is typed back", () => {
    const fresh = recipeAt(3, 2, "old: true");
    const changed = edit(null, fresh, "new: true");
    expect(changed?.draft.text).toBe("new: true");
    expect(edit(changed, fresh, "old: true")).toBeNull();
  });

  it("saves over a rename, but pins its revision once the YAML moved on", () => {
    const start = recipeAt(3, 2, "old: true");
    const changed = edit(null, start, "new: true");
    if (changed === null) throw new Error("expected an edit");
    const renamed = recipeAt(4, 2, "old: true");
    expect(isBehind(changed, renamed)).toBe(false);
    expect(yamlUpdateOf(changed, renamed)).toEqual({ yaml: "new: true", revision: 4 });
    const newer = recipeAt(5, 3, "theirs: true");
    expect(isBehind(changed, newer)).toBe(true);
    expect(yamlUpdateOf(changed, newer)).toEqual({ yaml: "new: true", revision: 3 });
    expect(textOf(edit(changed, newer, "theirs: true"))).toEqual({
      base: start,
      yaml: "theirs: true",
    });
  });

  it("keeps text typed while a save was in flight, against what was saved", () => {
    const start = recipeAt(3, 2, "old: true");
    const sent = edit(null, start, "new: true");
    if (sent === null) throw new Error("expected an edit");
    const saved = recipeAt(4, 3, "new: true");
    expect(savedEdit(sent, "new: true", saved)).toBeNull();
    expect(savedEdit(null, "new: true", saved)).toBeNull();
    const typing = edit(sent, start, "new: true\nmore: true");
    const kept = savedEdit(typing, "new: true", saved);
    expect(textOf(kept)).toEqual({ base: saved, yaml: "new: true\nmore: true" });
    expect(isBehind(kept, start)).toBe(false);
    expect(isBehind(kept, saved)).toBe(false);
    if (kept === null) throw new Error("expected the newer text kept");
    expect(yamlUpdateOf(kept, start)).toEqual({ yaml: "new: true\nmore: true", revision: 4 });
    expect(yamlUpdateOf(kept, saved)).toEqual({ yaml: "new: true\nmore: true", revision: 4 });
    expect(isBehind(kept, recipeAt(5, 4, "theirs: true"))).toBe(true);
  });
});

describe("recipe copies", () => {
  it("reads the catalogue entry from the YAML", () => {
    expect(creationOf({ name: " Saves: West ", slug: "west" })).toEqual({
      entry: { name: "Saves: West", slug: "west" },
    });
  });

  it("names every reason Create cannot make the entry, at its field", () => {
    const problems = (root: Record<string, string>) => {
      const made = creationOf(root);
      return "problems" in made
        ? made.problems.map((each) => `${each.path[0]}: ${each.message}`)
        : [];
    };
    expect(problems({ name: "Test", slug: "Bad ID" })).toEqual([
      "slug: Use lowercase letters, digits and dashes, starting with a letter or digit, 63 at most.",
    ]);
    expect(problems({ name: "", slug: "" })).toEqual([
      "slug: Fill this in.",
      "name: Fill this in.",
    ]);
    expect(problems({ name: "   ", slug: "a" })).toEqual([
      "name: Use letters or digits in the name, not only spaces.",
    ]);
    expect(problems({ name: "x".repeat(65), slug: "a" })).toEqual([
      "name: Keep the name to 64 characters.",
    ]);
  });

  it("copies the current display name, keeping scripts and the comment at the top", () => {
    const source = recipeAt(
      3,
      2,
      "# top\nname: Old # dropped\nslug: paper\nscript: |\n  name: Old\n",
    );
    const { text: copy, problem } = copyYamlOf(source);
    expect(problem).toBeNull();
    expect(copy).toBe("# top\nname: Paper copy\nslug: paper-copy\nscript: |\n  name: Old\n");
    expect(creationOf(draftOf(copy).root)).toEqual({
      entry: { name: "Paper copy", slug: "paper-copy" },
    });
    expect(slugProblemOf("paper-copy", source)).toContain("Duplicate");
    expect(slugProblemOf("paper", source)).toBeNull();
  });

  it("keeps the source as it is, and says why, when the form cannot rename the copy", () => {
    // Written out by the form, these 6,000 items take more YAML tokens than the node reads.
    const yaml = `slug: paper\nname: Paper\nruntime:\n  cmd: [${Array(6000).fill("a").join(",")}]\n`;
    const copy = copyYamlOf(recipeAt(3, 2, yaml));
    expect(copy.text).toBe(yaml);
    expect(copy.problem).toContain("YAML editor");
  });

  it("keeps a YAML-only source as it is and reports why on copy", () => {
    const yaml = "slug: paper\nname: !!str Paper\n";
    const copy = copyYamlOf(recipeAt(3, 2, yaml));
    expect(copy.text).toBe(yaml);
    expect(copy.problem).toContain("Paper");
    expect(copy.problem).toContain("tags");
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
  it("reads a name and a GID a row, empty rows aside, and writes them back alike", () => {
    const groups = [
      { name: "games", gid: 1000 },
      { name: "backups", gid: 1001 },
    ];
    const [games, backups] = shareGroupRows(groups);
    if (games === undefined || backups === undefined) throw new Error("no rows");
    const rows = [games, { name: "", value: "" }, { ...backups, name: " backups " }];
    expect(shareGroupsIn(rows)).toEqual({ groups, problems: [null, null, null] });
  });

  it("splits pasted groups by line, one without a GID included", () => {
    expect(splitShareGroups("games:1000\r\nmy backups")).toEqual([
      { name: "games", value: "1000" },
      { name: "my backups", value: "" },
    ]);
    expect(splitShareGroups("my backups")).toBeNull();
  });

  it("says which row is not a group", () => {
    const rows = [
      { name: "games", value: "1000" },
      { name: "root", value: "0" },
      { name: "", value: "12" },
    ];
    expect(shareGroupsIn(rows).problems.map((problem) => problem?.field)).toEqual([
      undefined,
      "value",
      "name",
    ]);
  });
});
