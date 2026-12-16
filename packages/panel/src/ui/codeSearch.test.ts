import { SearchQuery } from "@codemirror/search";
import { EditorSelection, EditorState } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";

import { formatMatches, scanMatches } from "./codeSearch.ts";

const stateOf = (doc: string, selection?: { from: number; to: number }) =>
  EditorState.create({
    doc,
    ...(selection === undefined
      ? {}
      : { selection: EditorSelection.single(selection.from, selection.to) }),
  });

describe("codeSearch", () => {
  it("counts matches and finds the one to select from the anchor, wrapping to the first", () => {
    const state = stateOf("ab ab ab ab");
    const query = new SearchQuery({ search: "ab" });
    expect(scanMatches(state, query, 4)).toEqual({
      count: { total: 4, current: 3, more: false },
      match: { from: 6, to: 8 },
    });
    expect(scanMatches(state, query, 10)).toEqual({
      count: { total: 4, current: 1, more: false },
      match: { from: 0, to: 2 },
    });
    // Counting only: the current match is the one selected.
    const selected = stateOf("ab ab ab ab", { from: 3, to: 5 });
    expect(scanMatches(selected, query, null)).toEqual({
      count: { total: 4, current: 2, more: false },
      match: null,
    });
  });

  it("stops counting at the limit, and past it only to find the match to select", () => {
    const state = stateOf("x ".repeat(1000));
    const query = new SearchQuery({ search: "x" });
    expect(formatMatches(scanMatches(state, query, null, 99).count)).toBe("? / 99+");
    const far = scanMatches(state, query, 1500, 99);
    expect(far.match).toEqual({ from: 1500, to: 1501 });
    expect(far.count).toEqual({ total: 99, current: null, more: true });
  });

  it("reads a text with no match once", () => {
    const state = stateOf("nothing to see here\n".repeat(1000));
    const query = new SearchQuery({ search: "needle" });
    const cursor = vi.spyOn(query, "getCursor");
    expect(scanMatches(state, query, 0)).toEqual({
      count: { total: 0, current: null, more: false },
      match: null,
    });
    expect(cursor).toHaveBeenCalledTimes(1);
  });

  it("says nothing of a pattern that is not one", () => {
    const query = new SearchQuery({ search: "(", regexp: true });
    expect(scanMatches(stateOf("("), query, 0).match).toBeNull();
  });
});
