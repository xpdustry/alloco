import { describe, expect, it } from "vitest";

import { echoed, emit } from "./echoes.ts";

describe("an editor's echoes", () => {
  it("takes a render trailing the view's typing as an echo, not a reload", () => {
    // The view held "ab" then "abc" before React rendered "ab" back.
    const pending = emit(emit([], "ab"), "abc");
    expect(echoed(pending, "ab")).toEqual(["abc"]);
    expect(echoed(["abc"], "abc")).toEqual([]);
  });

  it("tells a change from outside apart", () => {
    expect(echoed(emit([], "ab"), "reloaded from disk")).toBeNull();
  });

  it("awaits a bounded number of echoes", () => {
    let pending: ReadonlyArray<string> = [];
    for (let at = 0; at < 100; at += 1) pending = emit(pending, String(at));
    expect(pending).toHaveLength(32);
    expect(pending.at(-1)).toBe("99");
  });
});
