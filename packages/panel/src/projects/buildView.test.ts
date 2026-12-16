import { describe, expect, it } from "vitest";

import {
  addArg,
  argsCount,
  buildCreateOf,
  buildFormProblems,
  changeArg,
  EMPTY_BUILD,
  failureReason,
  filledArgs,
  isBuildable,
  removeArg,
  sourceName,
  stageOf,
  type ArgDraft,
} from "./buildView.ts";

const FORM = { ...EMPTY_BUILD, repository: "https://github.com/acme/web" };

let id = 1000;
const arg = (name: string, value: string, secret = false): ArgDraft => ({
  id: id++,
  name,
  value,
  secret,
});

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

  it("sends named arguments, secret ones flagged, and leaves blank rows out", () => {
    const form = {
      ...FORM,
      args: [arg(" VERSION ", "1.2"), arg("NPM_TOKEN", "s3cret", true), arg("", "")],
    };
    expect(isBuildable(buildFormProblems(form))).toBe(true);
    expect(buildCreateOf(form).args).toEqual({
      VERSION: { value: "1.2" },
      NPM_TOKEN: { value: "s3cret", secret: true },
    });
    expect(buildCreateOf(FORM).args).toBeUndefined();
  });

  it("puts each argument's problem on the input to fix", () => {
    const problems = buildFormProblems({
      ...FORM,
      args: [
        arg("1ST", "x"),
        arg("A", "x"),
        arg("A", "y"),
        arg("", "orphan"),
        arg("BIG", "x".repeat(4097), true),
        arg("NUL", "a\0b"),
        arg("TOKEN", "", true),
        arg("N".repeat(129), "x"),
      ],
    });
    expect(problems.args).toEqual([
      {
        field: "name",
        message: "Use letters, digits, and underscores, and do not start with a digit.",
      },
      null,
      { field: "name", message: "An argument with this name already exists." },
      { field: "name", message: "Name this argument." },
      { field: "value", message: "Must be 4,096 bytes or fewer." },
      { field: "value", message: "Cannot contain null characters." },
      { field: "value", message: "Enter a value for this secret." },
      { field: "name", message: "Must be 128 characters or fewer." },
    ]);
    expect(isBuildable(problems)).toBe(false);
  });

  it("keeps each row's identity as rows around it are added and removed", () => {
    const three = addArg(addArg(addArg([])));
    const ids = three.map((each) => each.id);
    expect(new Set(ids).size).toBe(3);
    const [first, second, third] = three;
    if (first === undefined || second === undefined || third === undefined)
      throw new Error("three rows");
    // Removing the first row leaves the others under their own ids, not shifted into its place.
    const left = removeArg(three, first.id);
    expect(left.map((each) => each.id)).toEqual([second.id, third.id]);
    const changed = changeArg(left, { ...third, name: "TOKEN", secret: true });
    expect(changed[1]).toEqual({ ...third, name: "TOKEN", secret: true });
    expect(changed[0]).toBe(second);
    // A new row never reuses a removed one's id.
    expect(addArg(changed).at(-1)?.id).not.toBe(first.id);
  });

  it("counts only filled rows toward the limit", () => {
    expect(filledArgs([arg("", ""), arg("A", ""), arg("", "x")])).toBe(2);
  });

  it("counts a build's arguments and its secret ones", () => {
    expect(argsCount({ A: { value: "1", secret: false } })).toBe("1");
    expect(
      argsCount({
        VERSION: { value: "1.2", secret: false },
        NPM_TOKEN: { value: null, secret: true },
      }),
    ).toBe("2 (1 secret)");
  });
});

describe("build history", () => {
  it("keeps the host visible outside GitHub", () => {
    expect(sourceName("https://github.com/acme/web.git/")).toBe("acme/web");
    expect(sourceName("https://git.example.com/acme/web.git")).toBe("git.example.com/acme/web");
  });

  it("prefers an actionable BuildKit error over the generic heading", () => {
    expect(
      failureReason("The build failed.\n#11 \u001b[31mERROR: missing file\u001b[0m\nfooter"),
    ).toBe("missing file");
    expect(failureReason("The build failed.\n#11 1.423 ERROR: missing file")).toBe("missing file");
    expect(
      failureReason(
        "https://git.example.com/repo at dev could not be fetched.\nfatal: missing ref",
      ),
    ).toBe("fatal: missing ref");
    expect(failureReason("The build failed.\nno clear error")).toBe("The build failed.");
    expect(failureReason("Disk full.\r\nERROR: interrupted")).toBe("Disk full.");
  });
});

describe("a running build's stage", () => {
  const TAGS = ["build.prepare", "build.fetch", "build.buildkit", "build.load", "build.cleanup"];
  const at = (...states: ReadonlyArray<"waiting" | "running" | "done" | "needs_attention">) =>
    states.map((state, index) => ({ tag: TAGS[index] ?? "", state }));

  it("is queued until a step starts, then names the first step left to finish", () => {
    expect(stageOf(at("waiting", "waiting", "waiting", "waiting", "waiting"))).toBe("Queued");
    expect(stageOf(at("running", "waiting", "waiting", "waiting", "waiting"))).toBe("Preparing");
    expect(stageOf(at("done", "waiting", "waiting", "waiting", "waiting"))).toBe("Fetching");
    expect(stageOf(at("done", "done", "running", "waiting", "waiting"))).toBe("Building");
    expect(stageOf(at("done", "done", "done", "needs_attention", "waiting"))).toBe("Loading");
    expect(stageOf(at("done", "done", "done", "done", "running"))).toBe("Finishing");
    expect(stageOf(at("done", "done", "done", "done", "done"))).toBe("Finishing");
  });

  it("says Building while its steps are unknown", () => {
    expect(stageOf(undefined)).toBe("Building");
    expect(stageOf([])).toBe("Building");
  });

  it("only finishes once a step failed or was cancelled", () => {
    const at = (
      ...states: ReadonlyArray<"waiting" | "running" | "done" | "failed" | "cancelled">
    ) => states.map((state, index) => ({ tag: TAGS[index] ?? "", state }));
    expect(stageOf(at("done", "failed", "waiting", "waiting", "running"))).toBe("Finishing");
    expect(stageOf(at("done", "done", "cancelled", "waiting", "waiting"))).toBe("Finishing");
    expect(stageOf([{ tag: "build.next", state: "running" }])).toBe("Building");
  });
});
