import { describe, expect, it } from "vitest";

import { insertedIn, rowProblems, splitLines, splitValues } from "./valueRows.ts";

describe("value rows", () => {
  it("splits what is pasted at commas, spaces and new lines, or at new lines only", () => {
    expect(splitValues("1.1.1.1, 8.8.8.8\r\n 9.9.9.9,,\t2606::1 ")).toEqual([
      "1.1.1.1",
      "8.8.8.8",
      "9.9.9.9",
      "2606::1",
    ]);
    expect(splitLines("easy \r\nhard, really\n\n")).toEqual(["easy ", "hard, really"]);
  });

  it("finds what was put into a text, repeated letters included", () => {
    expect(insertedIn("aa", "aaa")).toEqual({ before: "aa", text: "a", after: "" });
    expect(insertedIn("X-Id", "X-Org: 7")).toEqual({ before: "X-", text: "Org: 7", after: "" });
    expect(insertedIn("name", "")).toEqual({ before: "", text: "", after: "" });
  });

  it("puts each problem at its row, and counts filled rows only against the limit", () => {
    const check = (value: string) => (value === "bad" ? "Wrong." : null);
    expect(rowProblems(["a", "", " bad ", "b"], check, { noun: "name", max: 2 })).toEqual([
      null,
      null,
      "Wrong.",
      "Up to 2 names. Remove this one.",
    ]);
  });
});
