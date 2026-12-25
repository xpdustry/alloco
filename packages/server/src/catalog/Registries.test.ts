import { DOCKER_HUB } from "@alloco/core/images/ImageReference.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { canonicalRegistry, registryOf, select } from "./Registries.ts";

const account = (username: string) => Option.some({ username, secret: `sealed for ${username}` });

describe("catalog/Registries", () => {
  it("names the registry the engine would call for a reference", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["nginx", "docker.io"],
      [`library/nginx@sha256:${"a".repeat(64)}`, "docker.io"],
      ["xpdustry/imperium:latest", "docker.io"],
      ["index.docker.io/library/nginx", "docker.io"],
      ["GHCR.io/xpdustry/alloco", "ghcr.io"],
      ["localhost:5000/app", "localhost:5000"],
      // An uppercase first component is a host to Docker, never a Docker Hub namespace.
      ["Internal/app:1", "internal"],
    ];
    for (const [ref, registry] of cases) {
      assert.deepStrictEqual(registryOf(ref), Option.some(registry), ref);
    }
    assert.deepStrictEqual(registryOf("Internal/App"), Option.none());
  });

  it("spells Docker Hub's aliases docker.io", () => {
    assert.strictEqual(canonicalRegistry("registry-1.docker.io"), "docker.io");
    assert.strictEqual(canonicalRegistry("Quay.io"), "quay.io");
  });
  it("signs in with the organisation's account for the registry before the node's", () => {
    assert.deepStrictEqual(select(DOCKER_HUB, account("org"), account("node")), account("org"));
    assert.deepStrictEqual(select("ghcr.io", account("org"), account("node")), account("org"));
  });

  it("falls back to the node's account on Docker Hub only", () => {
    assert.deepStrictEqual(select(DOCKER_HUB, Option.none(), account("node")), account("node"));
    assert.deepStrictEqual(select("ghcr.io", Option.none(), account("node")), Option.none());
    assert.deepStrictEqual(select("ghcr.io", Option.none(), Option.none()), Option.none());
  });
});
