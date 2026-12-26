import { Ids } from "@alloco/contract";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { createHistoryRouter } from "../browser/historyRouter.ts";
import { testHistory } from "../browser/TestHistory.ts";
import { Navigation } from "./Navigation.ts";
import { paths } from "./routes.ts";

const LOBBY = paths.server(Ids.UnitId.make("unt_3rjwbb"));
const ARENA = paths.server(Ids.UnitId.make("unt_9kzmcc"));

it.effect("says when the place left behind was deleted, and only then", () =>
  Effect.gen(function* () {
    const fake = testHistory(paths.fleet);
    const navigation = yield* Navigation.make(createHistoryRouter(fake.host));
    const seen: Array<readonly [string, boolean]> = [];
    yield* navigation.places.pipe(
      Stream.runForEach(({ path, deserted }) => Effect.sync(() => seen.push([path, deserted]))),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    const deleted = (place: string) => place.startsWith(LOBBY);
    yield* navigation.navigate(ARENA);
    yield* navigation.leave(deleted, paths.fleet, { unguarded: true });
    yield* navigation.navigate(LOBBY);
    yield* navigation.leave(deleted, paths.fleet, { unguarded: true });
    fake.land();
    yield* navigation.navigate(paths.recipes);
    yield* Effect.yieldNow;
    expect(seen).toEqual([
      [ARENA, false],
      [LOBBY, false],
      [ARENA, true],
      [paths.recipes, false],
    ]);
  }),
);
