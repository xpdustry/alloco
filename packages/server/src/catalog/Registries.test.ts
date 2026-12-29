import { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import * as TestStore from "#store/TestStore.ts";

import { Integrations } from "./Integrations.ts";
import { Projects } from "./Projects.ts";
import { Registries } from "./Registries.ts";
import { catalogTest } from "./TestCatalog.ts";

layer(TestStore.platform, { buildPerTest: true })("catalog/Registries", (it) => {
  it.effect(
    "signs in with the organisation's account for a registry, before the node's for Docker Hub",
    catalogTest(function* ({ admin, org }) {
      const integrations = yield* Integrations;
      const registries = yield* Registries;
      const { id: project } = yield* (yield* Projects).create(admin, org, { name: "main" });
      const signIn = (address: string, username: string) =>
        integrations.create(admin, org, {
          name: username,
          kind: "registry",
          address,
          username,
          credential: Redacted.make(`token-of-${username}`),
        });
      const accounts = (refs: ReadonlyArray<string>) =>
        Effect.forEach(
          refs,
          (ref) =>
            Effect.map(registries.authFor(project, ref), (auth) =>
              auth === undefined ? null : [auth.username, Redacted.value(auth.password)],
            ),
          { concurrency: 1 },
        );
      yield* TestStore.write(
        registries.writeDockerHub(
          { username: "node", credential: "token-of-node", revision: 1 },
          0,
        ),
      );
      yield* signIn("GHCR.io", "packages");
      const refs = [
        "nginx",
        "index.docker.io/library/nginx",
        "ghcr.io/xpdustry/alloco",
        // An uppercase first component is a host to Docker, never a Docker Hub namespace.
        "Internal/app:1",
        "Internal/App",
      ];
      const node = ["node", "token-of-node"];
      const packages = ["packages", "token-of-packages"];
      const before = yield* accounts(refs);
      assert.deepStrictEqual(before, [node, node, packages, null, null]);

      yield* signIn("registry-1.docker.io", "hub");
      const hub = ["hub", "token-of-hub"];
      const after = yield* accounts(refs);
      assert.deepStrictEqual(after, [hub, hub, packages, null, null]);
      const all = yield* registries.authsFor(project);
      assert.deepStrictEqual(
        Object.entries(all).map(([registry, { username }]) => [registry, username]),
        [
          ["docker.io", "hub"],
          ["ghcr.io", "packages"],
        ],
      );
      const elsewhere = yield* registries.authsFor(Ids.ProjectId.make(`prj_${"0".repeat(26)}`));
      assert.deepStrictEqual(Object.keys(elsewhere), ["docker.io"]);
    }),
  );
});
