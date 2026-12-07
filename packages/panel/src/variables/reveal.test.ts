import { describe, expect, it } from "vitest";

import { SecretReveal } from "./reveal.ts";

/** A reveal whose answer arrives when the test says so. */
const pending = () => {
  const answers: Array<(text: string | null) => void> = [];
  const reveal = new SecretReveal(
    () =>
      new Promise((resolve) => {
        answers.push(resolve);
      }),
    () => Promise.resolve(),
  );
  const answer = (text: string | null) => {
    const next = answers.shift();
    if (next === undefined) throw new Error("no reveal on its way");
    next(text);
  };
  return { reveal, answer };
};

describe("a revealed secret", () => {
  it("shows the plaintext on request, and hides it again", async () => {
    const { reveal, answer } = pending();
    const shown = reveal.toggle();
    expect(reveal.getSnapshot().busy).toBe("reveal");
    answer("hunter2");
    await shown;
    expect(reveal.getSnapshot()).toEqual({ shown: "hunter2", busy: null, copied: false });
    await reveal.toggle();
    expect(reveal.getSnapshot().shown).toBeNull();
  });

  it("forgets the plaintext once the view holding it lets go", async () => {
    const { reveal, answer } = pending();
    const shown = reveal.toggle();
    answer("hunter2");
    await shown;
    const seen: Array<string | null> = [];
    reveal.subscribe(() => seen.push(reveal.getSnapshot().shown));
    reveal.release();
    expect(reveal.getSnapshot()).toEqual({ shown: null, busy: null, copied: false });
    expect(seen).toEqual([null]);
  });

  it("drops a reveal still on its way when the view lets go", async () => {
    const { reveal, answer } = pending();
    const shown = reveal.toggle();
    reveal.release();
    answer("hunter2");
    await shown;
    expect(reveal.getSnapshot()).toEqual({ shown: null, busy: null, copied: false });

    const copied: Array<string> = [];
    const copying = new SecretReveal(
      () => Promise.resolve("hunter2"),
      (text) => {
        copied.push(text);
        return Promise.resolve();
      },
    );
    const copy = copying.copyOut();
    copying.release();
    await copy;
    expect(copied).toEqual([]);
  });
});
