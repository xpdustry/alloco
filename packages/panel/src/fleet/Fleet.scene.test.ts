import { Access, Ids } from "@alloco/contract";
import { describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpApiClientError } from "effect/http-api";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { RetryReads } from "../api/refetch.ts";
import { ReadChoice } from "../browser/localChoices.ts";
import { FilterKeys } from "../ui/FilterField.ts";
import { Viewport } from "../ui/Viewport.ts";
import { FleetNoDeps } from "./Fleet.ts";

const cursor = "boot:1";

const org = Access.Organisation.make({
  id: Ids.OrgId.make("org_3rjwbb"),
  name: "Xpdustry",
  budget: { cpuMillis: null, memoryMiB: null, diskMiB: null },
  recipePolicy: { recipesOnly: false, allowedRecipeIds: null },
  portRanges: [],
  revision: 1,
  createdAt: DateTime.makeUnsafe("2026-12-01T12:00:00Z"),
});

const unreachable = HttpApiClientError.HttpApiClientError.make({ kind: "TransportError" });

const fleetOf = (orgId: Ids.OrgId | null) =>
  Effect.map(HtmlScene.make(FleetNoDeps, { orgId, waiting: false }), (scene) => {
    scene
      .shared(Viewport, { shell: "desktop", keyboard: false })
      .loaded("recipes", { cursor, recipes: [] })
      .loaded("orgs", { cursor, organisations: [org] })
      .loaded("pins", { cursor, projects: [], files: [] })
      .resolve(ReadChoice, null);
    return orgId === null ? scene : scene.loaded("organisation", { cursor, organisation: org });
  });

const loading = Locator.text("Loading servers…");

describe("Fleet", () => {
  it.effect("is named after the organisation, and says it is loading until its projects come", () =>
    Effect.gen(function* () {
      const scene = yield* fleetOf(org.id);
      scene
        .expect(HtmlLocator.role("heading", { name: "Xpdustry" }))
        .toHaveCount(1)
        .expect(loading)
        .toHaveCount(1)
        .loaded("projects", { cursor, projects: [] })
        .loaded("access", { cursor, answers: [] })
        .expectMount(FilterKeys())
        .expect(loading)
        .toBeAbsent()
        .expect(Locator.text("No projects yet"))
        .toHaveCount(1);
    }),
  );

  it.effect("tells someone without an organisation how to get into one", () =>
    Effect.gen(function* () {
      const scene = yield* fleetOf(null);
      scene.expect(Locator.text("You are not in an organisation yet")).toHaveCount(1);
    }),
  );

  it.effect("says what failed, and asks again", () =>
    Effect.gen(function* () {
      const scene = yield* fleetOf(org.id);
      scene
        .loadFailed("projects", unreachable)
        .expectMount(FilterKeys())
        .expect(HtmlLocator.role("alert"))
        .toHaveText(/Could not load projects/u)
        .click(HtmlLocator.role("button", { name: "Try again" }))
        .expectExact(RetryReads)
        .resolve(RetryReads, undefined);
    }),
  );
});
