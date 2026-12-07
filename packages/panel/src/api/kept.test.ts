import { describe, expect, it } from "vitest";

import { sessionDrafts } from "../drafts/sessionDraft.ts";
import {
  keptFamily,
  keyOf,
  MAX_FILES,
  MAX_TEXT,
  parseKept,
  type StoredEditorDraft,
} from "./kept.ts";

const memory = () => {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
};

const kept = (text: string): StoredEditorDraft => ({
  base: { file: { kind: "text", text: "motd=hi\n", bom: false, eol: "\n" }, version: '"v1"' },
  text,
});

describe("editor text kept across a sign-in", () => {
  it("gives back what was typed, per person and file", () => {
    const storage = memory();
    const drafts = sessionDrafts(keptFamily, () => storage);
    const mine = keyOf("prs_a", "unt_1", "/data/server.properties");
    drafts.write(mine, kept("motd=mine\n"));
    expect(drafts.read(mine)).toEqual(kept("motd=mine\n"));
    expect(drafts.read(keyOf("prs_b", "unt_1", "/data/server.properties"))).toBeNull();
  });

  it("forgets a draft once saved or discarded, and every draft on sign-out", () => {
    const storage = memory();
    const drafts = sessionDrafts(keptFamily, () => storage);
    const one = keyOf("prs_a", "unt_1", "/a");
    const two = keyOf("prs_a", "unt_1", "/b");
    drafts.write(one, kept("a"));
    drafts.write(two, kept("b"));
    drafts.write(one, null);
    expect(drafts.read(one)).toBeNull();
    expect(drafts.read(two)).toEqual(kept("b"));
    drafts.clear();
    expect(storage.items.size).toBe(0);
  });

  it("keeps only the last files, and none too large to hold", () => {
    const storage = memory();
    const drafts = sessionDrafts(keptFamily, () => storage);
    const keys = Array.from({ length: MAX_FILES + 3 }, (_, at) =>
      keyOf("prs_a", "unt_1", `/${at}`),
    );
    for (const key of keys) drafts.write(key, kept(key));
    expect(keys.filter((key) => drafts.read(key) !== null)).toEqual(keys.slice(3));
    const big = keyOf("prs_a", "unt_1", "/big");
    drafts.write(big, kept("x".repeat(MAX_TEXT + 1)));
    expect(drafts.read(big)).toBeNull();
  });

  it("reads junk as nothing kept", () => {
    expect(parseKept(undefined)).toBeNull();
    expect(parseKept({ text: "a", base: { version: 1 } })).toBeNull();
    expect(parseKept(JSON.parse(JSON.stringify(kept("a"))))).toEqual(kept("a"));
  });
});
