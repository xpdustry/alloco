import { describe, expect, it } from "vitest";

import { isObject } from "../api/wire.ts";
import { fits, sessionDrafts } from "./sessionDraft.ts";

const memory = () => {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
};

const broken = {
  getItem: () => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("QuotaExceededError");
  },
  removeItem: () => {
    throw new Error("SecurityError");
  },
};

const initial = { username: "", unlimited: true, budget: { cpu: "4", disk: "50" } };
type Setup = typeof initial | { readonly username: string; readonly budget: unknown };

const setupIn = (storage: ReturnType<typeof memory> | typeof broken | null) =>
  sessionDrafts<Setup>(
    { family: "setup", parse: (stored) => (fits(initial, stored) ? stored : null) },
    () => storage,
  );

describe("a session draft", () => {
  it("comes back as it was written", () => {
    const storage = memory();
    const drafts = setupIn(storage);
    const typed = { username: "piper", unlimited: false, budget: { cpu: null, disk: "100" } };
    drafts.write("form", typed);
    expect(storage.items.has("alloco_draft_setup_form")).toBe(true);
    expect(setupIn(storage).read("form")).toEqual(typed);
  });

  it("is none when nothing was stored, or there is no storage", () => {
    expect(setupIn(memory()).read("form")).toBeNull();
    expect(setupIn(null).read("form")).toBeNull();
  });

  it("is none when the stored text is not JSON, or no longer fits", () => {
    const storage = memory();
    storage.setItem("alloco_draft_setup_form", "{not json");
    expect(setupIn(storage).read("form")).toBeNull();
    setupIn(storage).write("form", { username: "piper", budget: 42 });
    expect(setupIn(storage).read("form")).toBeNull();
  });

  it("survives storage that refuses every call", () => {
    const drafts = setupIn(broken);
    expect(drafts.read("form")).toBeNull();
    expect(() => drafts.write("form", initial)).not.toThrow();
    expect(() => drafts.clear()).not.toThrow();
  });

  it("stores only what the family keeps, as the family stores it", () => {
    const storage = memory();
    const drafts = sessionDrafts<{ readonly name: string; readonly secret: string }>(
      {
        family: "form",
        parse: (stored) =>
          isObject(stored) && typeof stored["name"] === "string"
            ? { name: stored["name"], secret: "" }
            : null,
        stored: ({ name }) => ({ name }),
        keeps: ({ name }) => name !== "",
      },
      () => storage,
    );
    drafts.write("a", { name: "nightly", secret: "hunter2" });
    expect([...storage.items.values()].join("")).not.toContain("hunter2");
    expect(drafts.read("a")).toEqual({ name: "nightly", secret: "" });
    drafts.write("a", { name: "", secret: "" });
    expect(drafts.read("a")).toBeNull();
  });

  it("forgets one draft, or every draft of its family and no other", () => {
    const storage = memory();
    const drafts = setupIn(storage);
    const other = sessionDrafts({ family: "other", parse: (stored) => stored }, () => storage);
    drafts.write("one", initial);
    drafts.write("two", initial);
    other.write("kept", 1);
    drafts.write("one", null);
    expect(drafts.read("one")).toBeNull();
    expect(drafts.read("two")).toEqual(initial);
    drafts.clear();
    expect(drafts.read("two")).toBeNull();
    expect(other.read("kept")).toBe(1);
  });
});

describe("a stored draft's shape", () => {
  it("fits when every field has the kind the form expects", () => {
    expect(fits(initial, { ...initial, extra: 1 })).toBe(true);
    expect(fits(initial, { ...initial, budget: { cpu: null, disk: "1" } })).toBe(true);
    expect(fits("", "kept")).toBe(true);
    expect(fits(null, "kept")).toBe(true);
  });

  it("does not fit with a field missing or of another kind", () => {
    expect(fits(initial, { username: "piper", unlimited: true })).toBe(false);
    expect(fits(initial, { ...initial, unlimited: "yes" })).toBe(false);
    expect(fits(initial, { ...initial, budget: { cpu: 8, disk: "1" } })).toBe(false);
    expect(fits(initial, { ...initial, budget: [] })).toBe(false);
    expect(fits(initial, null)).toBe(false);
    expect(fits(initial, [1, 2])).toBe(false);
    expect(fits("", 3)).toBe(false);
  });
});
