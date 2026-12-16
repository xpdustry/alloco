import { describe, expect, it } from "vitest";

import { brandOf } from "./brands.ts";

describe("brandOf", () => {
  it("marks a Cloudflare zone as Cloudflare", () => {
    expect(brandOf("cloudflare", "xpdustry.com")).toBe("cloudflare");
  });

  it("names the forge a Git prefix points at, else Git", () => {
    expect(brandOf("git", "https://github.com/xpdustry")).toBe("github");
    expect(brandOf("git", "https://gitlab.com/group")).toBe("gitlab");
    expect(brandOf("git", "https://gitlab.example.com/group")).toBe("gitlab");
    expect(brandOf("git", "https://codeberg.org/someone")).toBe("codeberg");
    expect(brandOf("git", "https://git.example.com/team")).toBe("git");
    expect(brandOf("git", "https://notgithub.com/team")).toBe("git");
  });

  it("names the registry host, else the OCI mark", () => {
    expect(brandOf("registry", "docker.io")).toBe("docker");
    expect(brandOf("registry", "ghcr.io")).toBe("github");
    expect(brandOf("registry", "registry.gitlab.com")).toBe("gitlab");
    expect(brandOf("registry", "registry.example.com:5000")).toBe("oci");
  });

  it("names known S3 providers and leaves any other endpoint unbranded", () => {
    expect(brandOf("s3", "https://abc.r2.cloudflarestorage.com")).toBe("cloudflare");
    expect(brandOf("s3", "https://s3.eu-central-003.backblazeb2.com")).toBe("backblaze");
    expect(brandOf("s3", "http://minio.lan:9000")).toBe("minio");
    expect(brandOf("s3", "https://s3.eu-west-1.amazonaws.com")).toBeNull();
    expect(brandOf("s3", "not a url")).toBeNull();
  });
});
