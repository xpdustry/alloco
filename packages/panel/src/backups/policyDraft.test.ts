import { describe, expect, it } from "vitest";

import { sessionDrafts } from "../drafts/sessionDraft.ts";
import { LOCAL_DRAFT } from "./destinationDraft.ts";
import { parseDraft, policyFamily } from "./policyDraft.ts";

describe("policy drafts", () => {
  it("reads back a stored draft", () => {
    const draft = { target: "new", name: "nightly", tiers: { daily: 7, weekly: 4 } };
    expect(parseDraft(draft)).toEqual(draft);
  });

  it("keeps the revision an edit began from", () => {
    const draft = { target: "bkp_1", name: "nightly", tiers: { daily: 7 }, revision: 3 };
    expect(parseDraft(draft)).toEqual(draft);
    expect(parseDraft({ ...draft, revision: "3" })).toEqual({
      target: "bkp_1",
      name: "nightly",
      tiers: { daily: 7 },
    });
    expect(parseDraft({ ...draft, revision: -1 })).not.toHaveProperty("revision");
  });

  it("accepts zero-count tiers as the node does, and drops them", () => {
    expect(parseDraft({ target: "new", name: "x", tiers: { daily: 7, weekly: 0 } })).toEqual({
      target: "new",
      name: "x",
      tiers: { daily: 7 },
    });
  });

  it("ignores junk", () => {
    expect(parseDraft(null)).toBeNull();
    expect(parseDraft(undefined)).toBeNull();
    expect(parseDraft([])).toBeNull();
    expect(parseDraft({ target: "new", name: "x", tiers: { yearly: 1 } })).toBeNull();
    expect(parseDraft({ target: "new", name: "x", tiers: { daily: -1 } })).toBeNull();
    expect(parseDraft({ target: "new", name: "x", tiers: { daily: 1.5 } })).toBeNull();
    expect(parseDraft({ target: 1, name: "x", tiers: {} })).toBeNull();
  });

  it("restores the destination typed, falling back to the node's own past junk", () => {
    const destination = {
      kind: "s3",
      integrationId: "int_1",
      bucket: "backups",
      region: "auto",
      prefix: "alloco/",
      addressing: "virtual",
    } as const;
    expect(parseDraft({ target: "new", name: "x", tiers: {}, destination })).toEqual({
      target: "new",
      name: "x",
      tiers: {},
      destination,
    });
    expect(
      parseDraft({ target: "new", name: "x", tiers: {}, destination: { kind: "ftp", bucket: 1 } }),
    ).toMatchObject({ destination: LOCAL_DRAFT });
  });

  it("has no draft where there is no storage", () => {
    expect(sessionDrafts(policyFamily, () => null).read("org_1")).toBeNull();
  });
});
