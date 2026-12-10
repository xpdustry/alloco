import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import { familiar, type ImageReference, parse, pinnedTo } from "./ImageReference.ts";

const DIGEST = `sha256:${"0123456789abcdef".repeat(4)}`;

const parsed = (ref: string): ImageReference =>
  Result.match(parse(ref), {
    onSuccess: (reference) => reference,
    onFailure: (reason) => assert.fail(`${ref}: ${reason}`),
  });

describe("catalog/ImageReference", () => {
  it("splits the registry host off as distribution/reference's splitDockerDomain does", () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ["nginx", "docker.io", "library/nginx"],
      ["nginx:1.27", "docker.io", "library/nginx"],
      ["library/nginx", "docker.io", "library/nginx"],
      ["xpdustry/imperium", "docker.io", "xpdustry/imperium"],
      ["a/b/c", "docker.io", "a/b/c"],
      ["docker.io/nginx", "docker.io", "library/nginx"],
      ["docker.io/xpdustry/imperium", "docker.io", "xpdustry/imperium"],
      ["index.docker.io/nginx", "docker.io", "library/nginx"],
      ["registry-1.docker.io/xpdustry/imperium", "registry-1.docker.io", "xpdustry/imperium"],
      ["ghcr.io/xpdustry/alloco:1", "ghcr.io", "xpdustry/alloco"],
      ["localhost/app", "localhost", "app"],
      ["localhost:5000/app", "localhost:5000", "app"],
      ["internal:5000/team/app", "internal:5000", "team/app"],
      ["[::1]:5000/app", "[::1]:5000", "app"],
      ["Internal/app", "Internal", "app"],
      ["myREGISTRY/team/app", "myREGISTRY", "team/app"],
      // `localhost:5000` without a slash is Docker Hub's `library/localhost`, tagged 5000.
      ["localhost:5000", "docker.io", "library/localhost"],
    ];
    for (const [ref, domain, path] of cases) {
      const { domain: gotDomain, path: gotPath } = parsed(ref);
      assert.deepStrictEqual({ domain: gotDomain, path: gotPath }, { domain, path }, ref);
    }
  });

  it("bounds the repository path at 255 characters, not the host before it", () => {
    assert.strictEqual(parsed(`registry.example/${"a".repeat(250)}`).path, "a".repeat(250));
    assert.strictEqual(parsed(`ghcr.io/${"a".repeat(255)}`).path.length, 255);
  });

  it("reads tags and digests", () => {
    assert.deepStrictEqual(parsed(`ghcr.io/a/b:v1@${DIGEST}`), {
      domain: "ghcr.io",
      path: "a/b",
      tag: "v1",
      digest: DIGEST,
    });
    assert.include(parsed("localhost:5000/app:dev"), { tag: "dev", digest: undefined });
  });

  it("refuses what Docker refuses, and digests alloco cannot pin", () => {
    for (const ref of [
      "",
      "Nginx",
      "ghcr.io/Team/app",
      "Internal/App",
      "ghcr.io/",
      "nginx:",
      "nginx:bad/tag",
      "-nginx",
      "a//b",
      "bad_host:port/app",
      "0123456789abcdef".repeat(4),
      "nginx@sha256:",
      `nginx@sha512:${"a".repeat(128)}`,
      `ghcr.io/${"a".repeat(256)}`,
      "docker.io/Foo/bar:1",
    ]) {
      assert.isTrue(Result.isFailure(parse(ref)), ref);
    }
  });

  it("spells references as Docker's familiar names, which read back to the same registry", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["docker.io/library/nginx:1", "nginx:1"],
      ["index.docker.io/xpdustry/imperium", "xpdustry/imperium"],
      ["docker.io/library/a/b", "library/a/b"],
      ["Internal/app:1", "Internal/app:1"],
      ["localhost/app", "localhost/app"],
      // Shortened, these would name the registry their first component looks like.
      ["docker.io/localhost/app:1", "docker.io/localhost/app:1"],
      ["docker.io/my.org/app", "docker.io/my.org/app"],
      ["docker.io/library/localhost:1", "localhost:1"],
    ];
    for (const [ref, spelled] of cases) {
      assert.strictEqual(familiar(parsed(ref)), spelled, ref);
      assert.deepStrictEqual(parsed(spelled), parsed(ref), spelled);
    }
    assert.strictEqual(pinnedTo(parsed("nginx:1.27"), DIGEST), `nginx@${DIGEST}`);
    assert.strictEqual(pinnedTo(parsed("Internal/app:1"), DIGEST), `Internal/app@${DIGEST}`);
    assert.strictEqual(
      pinnedTo(parsed("docker.io/localhost/app:1"), DIGEST),
      `docker.io/localhost/app@${DIGEST}`,
    );
  });
});
