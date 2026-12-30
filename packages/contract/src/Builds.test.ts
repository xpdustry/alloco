import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

import * as Builds from "./Builds.ts";

const isSource = Schema.is(Builds.BuildCreate);

describe("Builds", () => {
  it("builds from an https repository and paths that stay inside it", () => {
    const repository = "https://github.com/acme/app.git";
    assert.deepStrictEqual(
      Arr.map(
        [
          { repository, ref: "main" },
          { repository, ref: "v1", context: "services/web", dockerfile: "docker/Dockerfile" },
          { repository: "http://github.com/acme/app", ref: "main" },
          { repository: "https://bot:secret@github.com/acme/app", ref: "main" },
          { repository: "https://github.com/acme/app?x=1", ref: "main" },
          { repository, ref: "" },
          { repository, ref: "main", context: "/etc" },
          { repository, ref: "main", dockerfile: "../Dockerfile" },
          { repository, ref: "main", dockerfile: "x\n/../../../../etc/passwd" },
          { repository, ref: "main", dockerfile: "x\u2028/../etc/passwd" },
          { repository, ref: "main", context: "web\r" },
          { repository, ref: "main", dockerfile: "Dockerfile\0" },
          { repository, ref: "main", context: "a/b..c" },
        ],
        isSource,
      ),
      [true, true, false, false, false, false, false, false, false, false, false, false, false],
    );
  });

  it("takes a Dockerfile with something in it, up to 64 KiB and without NUL", () => {
    assert.deepStrictEqual(
      Arr.map(
        ["FROM scratch\n", " \n", "\0", "FROM scratch\0\n", "é".repeat(32 * 1024 + 1)],
        Schema.is(Builds.DockerfileContent),
      ),
      [true, false, false, false, false],
    );
  });

  it("takes one branch, tag or full commit id, never a refspec", () => {
    const repository = "https://github.com/acme/app";
    const taken = (ref: string) => isSource({ repository, ref });
    assert.deepStrictEqual(
      Arr.map(
        [
          "main",
          "v1.2.0",
          "feature/login",
          "refs/tags/v1",
          "a".repeat(40),
          "b".repeat(64),
          "v1.2.3+build.1",
          "debian-12+deb12u1",
          "feature/café",
          "发布/v1",
        ],
        taken,
      ),
      Arr.makeBy(10, () => true),
    );
    assert.deepStrictEqual(
      Arr.map(
        [
          "main:refs/heads/evil",
          "+refs/heads/main",
          "refs/heads/*",
          "main^",
          "main~1",
          "-x",
          "--upload-pack=touch",
          "a..b",
          ".hidden",
          "topic.lock",
          "main@{1}",
          "a//b",
          "a b",
          "a?",
          "ab[c]",
          "main/",
          "a\\b",
          "tab\there",
          "del\u007f",
        ],
        taken,
      ),
      Arr.makeBy(19, () => false),
    );
  });

  it("bounds build arguments by count, name and value bytes", () => {
    const repository = "https://github.com/acme/app";
    const withArgs = (args: unknown) => isSource({ repository, ref: "main", args });
    const many = (count: number) =>
      Object.fromEntries(Arr.makeBy(count, (index) => [`A${index}`, { value: "x" }]));
    assert.deepStrictEqual(
      Arr.map(
        [
          { VERSION: { value: "1.2" }, _token: { value: "s3cret", secret: true } },
          { EMPTY: { value: "" }, DROPPED: null },
          many(Builds.MAX_BUILD_ARGS),
          { MAX: { value: "é".repeat(Builds.MAX_BUILD_ARG_BYTES / 2) } },
          many(Builds.MAX_BUILD_ARGS + 1),
          { OVER: { value: "é".repeat(Builds.MAX_BUILD_ARG_BYTES / 2) + "x" } },
          { "1ST": { value: "x" } },
          { "A-B": { value: "x" } },
          { "": { value: "x" } },
          { NUL: { value: "a\0b" } },
          { PLAIN: "x" },
          { FLAG: { value: "x", secret: "yes" } },
        ],
        withArgs,
      ),
      [true, true, true, true, false, false, false, false, false, false, false, false],
    );
  });
});
