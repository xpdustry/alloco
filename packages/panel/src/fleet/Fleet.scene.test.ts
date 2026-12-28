import type { Ids } from "@alloco/contract";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpApiClientError } from "effect/http-api";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { testMe, testOrg as org } from "../access/TestAccount.ts";
import { RetryReads } from "../api/refetch.ts";
import { ReadChoice } from "../browser/localChoices.ts";
import { RetryButton } from "../ui/Callout.ts";
import { FilterKeys } from "../ui/FilterField.ts";
import { Viewport } from "../ui/Viewport.ts";
import { Fleet } from "./Fleet.ts";

const cursor = "boot:1";

const unreachable = HttpApiClientError.HttpApiClientError.make({ kind: "TransportError" });

const fleetOf = (orgId: Ids.OrgId | null) =>
  Effect.map(
    HtmlScene.make(Fleet, {
      orgId,
      waiting: false,
      me: { ...testMe(), organisations: orgId === null ? [] : [org] },
    }),
    (scene) => {
      scene.shared(Viewport, { shell: "desktop", keyboard: false }).resolve(ReadChoice, null);
      return scene;
    },
  );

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
        .loaded("fleet", { cursor, projects: [], canCreateProject: false })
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
        .loadFailed("fleet", unreachable)
        .expectMount(FilterKeys())
        .expect(HtmlLocator.role("alert"))
        .toHaveText(/Could not load projects/u);
      const retry = yield* HtmlScene.make(RetryButton, { pending: false });
      retry
        .click(HtmlLocator.role("button", { name: "Try again" }))
        .expectExact(RetryReads)
        .resolve(RetryReads, undefined);
    }),
  );
});
