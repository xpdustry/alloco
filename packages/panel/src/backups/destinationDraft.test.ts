import { describe, expect, it } from "vitest";

import {
  destinationDraftOf,
  destinationIn,
  destinationProblem,
  destinationProblems,
  LOCAL_DRAFT,
  sameDestination,
} from "./destinationDraft.ts";

const s3 = {
  ...LOCAL_DRAFT,
  kind: "s3",
  integrationId: "int_1",
  bucket: " backups ",
  prefix: " nightly/ ",
} as const;

describe("a backup policy's destination", () => {
  it("is the node's own until an S3 integration is picked", () => {
    expect(destinationIn(LOCAL_DRAFT)).toEqual({ kind: "local" });
    expect(destinationProblem({ ...s3, integrationId: "" })).toBe("Select an S3 integration.");
  });

  it("names a whole bucket, trimmed", () => {
    expect(destinationIn(s3)).toEqual({
      kind: "s3",
      integrationId: "int_1",
      bucket: "backups",
      region: "us-east-1",
      prefix: "nightly/",
      addressing: "path",
    });
    expect(destinationProblem({ ...s3, bucket: "" })).toMatch(/bucket/u);
    expect(destinationProblem({ ...s3, bucket: "my backups" })).toMatch(/no spaces/u);
    expect(destinationProblem({ ...s3, region: " " })).toMatch(/region/u);
    expect(destinationProblem({ ...s3, prefix: "x".repeat(513) })).toMatch(/prefix/u);
  });

  it("tells each field what is wrong with it", () => {
    expect(destinationProblems(s3)).toEqual({});
    expect(destinationProblems(LOCAL_DRAFT)).toEqual({});
    expect(destinationProblems({ ...s3, bucket: "my backups", region: "" })).toEqual({
      bucket: expect.stringMatching(/no spaces/u),
      region: expect.stringMatching(/region/u),
    });
  });

  it("reads back as the draft that saved it", () => {
    const saved = destinationIn(s3);
    expect(saved).not.toBeNull();
    if (saved !== null) expect(sameDestination(destinationDraftOf(saved), s3)).toBe(true);
    expect(sameDestination(LOCAL_DRAFT, s3)).toBe(false);
    expect(sameDestination({ ...LOCAL_DRAFT, bucket: "kept while local" }, LOCAL_DRAFT)).toBe(true);
  });
});
