import { describe, expect, it } from "vitest";

import { editOf, seenIn } from "./seen.ts";

interface File {
  readonly revision: number;
  readonly name: string;
  readonly content: string;
  readonly executable: boolean;
}

const at2: File = { revision: 2, name: "a.cfg", content: "a=1\n", executable: false };
const draftOf = ({ content, executable }: File) => ({ content, executable });

describe("editOf", () => {
  it("follows the live read until the person changes something", () => {
    const later = { ...at2, revision: 3, content: "a=1\ntheirs=1\n" };
    const shown = editOf(later, draftOf, null);
    expect(shown).toEqual({ base: later, value: draftOf(later), touched: false, moved: false });
  });

  it("keeps the read a draft was made over, so its save is refused once someone changed it", () => {
    // R3-01: the dialog's fields were seeded at revision 2; someone saved revision 3 meanwhile.
    const held = { base: at2, value: { content: "a=2\n", executable: false } };
    const theirs = { ...at2, revision: 3, content: "a=1\ntheirs=1\n", executable: true };
    const edit = editOf(theirs, draftOf, held);
    expect(seenIn(edit.base)).toBe(2);
    expect(edit.value).toEqual(held.value);
    expect(edit.moved).toBe(true);
  });

  it("moves the base forward over a change to nothing the draft shows", () => {
    const held = { base: at2, value: { content: "a=2\n", executable: false } };
    const renamed = { ...at2, revision: 3, name: "b.cfg" };
    const edit = editOf(renamed, draftOf, held);
    expect(edit.base).toBe(renamed);
    expect(edit.moved).toBe(false);
  });

  it("lets go of a draft back to what it was made over while nobody else changed it", () => {
    // Undone by hand: nothing is left to save, so the form follows live data again.
    const held = { base: at2, value: draftOf(at2) };
    expect(editOf(at2, draftOf, held)).toEqual({
      base: at2,
      value: draftOf(at2),
      touched: false,
      moved: false,
    });
    const renamed = { ...at2, revision: 3, name: "b.cfg" };
    expect(editOf(renamed, draftOf, held)).toEqual({
      base: renamed,
      value: draftOf(renamed),
      touched: false,
      moved: false,
    });
  });

  it("holds a draft someone else moved the record under, even one spelling what it was made over", () => {
    // Typing "prod-eu" over "prod" while someone renamed it "staging": on the way the draft reads
    // "prod" again, and must neither jump to theirs nor lose the notice.
    const held = { base: at2, value: draftOf(at2) };
    const theirs = { ...at2, revision: 3, content: "a=1\ntheirs=1\n" };
    expect(editOf(theirs, draftOf, held)).toEqual({
      base: at2,
      value: draftOf(at2),
      touched: true,
      moved: true,
    });
  });

  it("never moves the base back to an older read", () => {
    const held = { base: { ...at2, revision: 4 }, value: draftOf(at2) };
    expect(editOf(at2, draftOf, held).base.revision).toBe(4);
  });
});

describe("seenIn", () => {
  it("refuses what is not a revision", () => {
    expect(seenIn({ revision: 0 })).toBe(0);
    expect(() => seenIn({ revision: -1 })).toThrow(RangeError);
    expect(() => seenIn({ revision: 1.5 })).toThrow(RangeError);
  });
});
