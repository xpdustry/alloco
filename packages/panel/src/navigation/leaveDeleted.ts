import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Query } from "effect/ui";

import { forgetQueryValue } from "../api/retainedQueryValue.ts";
import { Navigation } from "./Navigation.ts";

/** Leaves the screens of what has just been deleted, whatever is unsaved there. */
export const leaveDeleted = Effect.gen(function* () {
  const { leave, places } = yield* Navigation;
  const cache = yield* Query.Cache;
  const scope = yield* Effect.scope;
  return Effect.fnUntraced(function* <A extends Parameters<typeof forgetQueryValue>[0]>(
    id: string,
    home: string,
    peek: Effect.Effect<A, never, Query.Cache>,
  ) {
    const isHere = (location: string) => location.includes(id);
    const read = yield* Effect.provideService(peek, Query.Cache, cache);
    // Going back takes the browser a moment, and the screen needs its heading until then.
    yield* places.pipe(
      Stream.filter(({ path }) => !isHere(path)),
      Stream.take(1),
      Stream.runForEach(() => Effect.sync(() => forgetQueryValue(read))),
      Effect.forkIn(scope, { startImmediately: true }),
    );
    yield* leave(isHere, home, { unguarded: true });
  });
});
