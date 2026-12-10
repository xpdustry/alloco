import { describe, expect, it } from "vitest";

import { buildFormProblems, EMPTY_BUILD, isBuildable } from "./buildView.ts";

const FORM = { ...EMPTY_BUILD, repository: "https://github.com/acme/web" };

describe("a new build's form", () => {
  it("builds a public repository's default branch", () => {
    expect(isBuildable(buildFormProblems(FORM))).toBe(true);
  });

  it("puts each problem on its own field", () => {
    const problems = buildFormProblems({
      ...FORM,
      ref: "bad ref",
      context: "../outside",
    });
    expect(problems.repository).toBeNull();
    expect(problems.ref).toMatch(/branch, tag/u);
    expect(problems.context).toMatch(/relative/u);
    expect(problems.dockerfile).toBeNull();
    expect(isBuildable(problems)).toBe(false);
  });

  it("refuses credentials in the repository URL", () => {
    expect(
      buildFormProblems({ ...FORM, repository: "https://me:token@github.com/acme/web" }).repository,
    ).toMatch(/without credentials/u);
  });
});
