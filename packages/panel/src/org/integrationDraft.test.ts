import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { seenIn } from "../api/seen.ts";
import {
  blankDraft,
  createOf,
  draftOf,
  draftProblems,
  isChanged,
  isReady,
  isUnencrypted,
  updateOf,
} from "./integrationDraft.ts";

const minio: Schemas["Integration"] = {
  id: "int_01m85gqsfzechbs1mkz6dfye63",
  organisationId: "org_01m85gqsfzechbs1mkz6dfye63",
  name: "MinIO",
  kind: "s3",
  address: "http://192.168.1.20:9000",
  accessKeyId: "minioadmin",
  username: null,
  hasCredential: true,
  revision: 3,
  createdAt: "2026-11-24T00:00:00.000Z",
  updatedAt: "2026-11-24T00:00:00.000Z",
};

describe("integration drafts", () => {
  it("sends an s3 store's key id beside its secret, and a zone's token alone", () => {
    const s3 = {
      ...blankDraft("s3"),
      name: " MinIO ",
      address: " https://s3.example.com ",
      accessKeyId: " AKIA0EXAMPLE ",
      secret: "secret",
    };
    expect(createOf(s3)).toEqual({
      name: "MinIO",
      kind: "s3",
      address: "https://s3.example.com",
      accessKeyId: "AKIA0EXAMPLE",
      credential: "secret",
    });
    const zone = { ...s3, kind: "cloudflare" as const, address: "example.com" };
    expect(createOf(zone)).not.toHaveProperty("accessKeyId");
  });

  it("needs an s3 store's key id, and a new integration's secret", () => {
    const s3 = { ...blankDraft("s3"), name: "MinIO", address: "http://nas:9000", secret: "s" };
    expect(isReady(s3, "create")).toBe(false);
    expect(isReady({ ...s3, accessKeyId: "ak" }, "create")).toBe(true);
    expect(isReady({ ...s3, accessKeyId: "ak", secret: "" }, "create")).toBe(false);
    expect(isReady({ ...s3, accessKeyId: "ak", secret: "" }, "edit")).toBe(true);
    const zone = { ...blankDraft("cloudflare"), name: "Main", address: "example.com", secret: "t" };
    expect(isReady(zone, "create")).toBe(true);
  });

  it("sends a registry's username, and needs one", () => {
    const registry = {
      ...blankDraft("registry"),
      name: "GHCR",
      address: " ghcr.io ",
      secret: "token",
    };
    expect(isReady(registry, "create")).toBe(false);
    expect(createOf({ ...registry, username: " phinner " })).toEqual({
      name: "GHCR",
      kind: "registry",
      address: "ghcr.io",
      username: "phinner",
      credential: "token",
    });
    expect(createOf({ ...registry, kind: "git" as const })).not.toHaveProperty("username");
  });

  it("warns only for an s3 store over plain http", () => {
    expect(isUnencrypted({ ...blankDraft("s3"), address: " HTTP://nas:9000" })).toBe(true);
    expect(isUnencrypted({ ...blankDraft("s3"), address: "https://nas:9000" })).toBe(false);
    expect(isUnencrypted({ ...blankDraft("git"), address: "http://git.example" })).toBe(false);
  });

  it("sends only what changed, keeping the sealed secret and the key id left alone", () => {
    expect(updateOf(minio, draftOf(minio), seenIn(minio))).toEqual({ revision: 3 });
    expect(
      updateOf(minio, { ...draftOf(minio), accessKeyId: " ak2 ", secret: "sk2" }, seenIn(minio)),
    ).toEqual({
      revision: 3,
      accessKeyId: "ak2",
      credential: "sk2",
    });
    expect(
      updateOf(minio, { ...draftOf(minio), address: "https://s3.example.com" }, seenIn(minio)),
    ).toEqual({
      revision: 3,
      address: "https://s3.example.com",
    });
  });

  it("refuses spaces in a registry username or secret before the server does", () => {
    const registry = {
      ...blankDraft("registry"),
      name: "GHCR",
      address: "ghcr.io",
      username: " octo ",
      secret: "ghp_token",
    };
    expect(draftProblems(registry, "Access token")).toEqual({ username: null, secret: null });
    expect(isReady(registry, "create")).toBe(true);
    expect(draftProblems({ ...registry, username: "octo cat" }, "Access token").username).toBe(
      "The username cannot contain spaces.",
    );
    expect(isReady({ ...registry, secret: "   " }, "create")).toBe(false);
    expect(draftProblems({ ...registry, secret: "ghp token" }, "Access token").secret).toBe(
      "The access token cannot contain spaces.",
    );
  });

  it("sees no change in an untouched or only re-padded edit, so it is not saved", () => {
    expect(isChanged(minio, draftOf(minio))).toBe(false);
    expect(isChanged(minio, { ...draftOf(minio), name: " MinIO " })).toBe(false);
    expect(isChanged(minio, { ...draftOf(minio), name: "NAS" })).toBe(true);
    expect(isChanged(minio, { ...draftOf(minio), accessKeyId: "other" })).toBe(true);
    expect(isChanged(minio, { ...draftOf(minio), secret: "new" })).toBe(true);
  });
});
