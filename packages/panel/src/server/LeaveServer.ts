import { Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Query } from "effect/ui";

import { GetUnit } from "../api/queries.ts";
import { forgetQueryValue } from "../api/retainedQueryValue.ts";
import { Navigation } from "../navigation/Navigation.ts";

/** Leaves the screens of a server that has just been deleted, whatever is unsaved there. */
export class LeaveServer extends Command.Service<LeaveServer>()("panel/LeaveServer", {
  args: { unitId: Ids.UnitId, home: Schema.String },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = LeaveServer.toLayer(
    Effect.gen(function* () {
      const { leave, places } = yield* Navigation;
      const cache = yield* Query.Cache;
      const scope = yield* Effect.scope;
      return Effect.fnUntraced(function* ({ unitId, home }) {
        const isHere = (location: string) => location.includes(unitId);
        const read = yield* GetUnit.peek({ params: { unitId } }).pipe(
          Effect.provideService(Query.Cache, cache),
        );
        // Going back takes the browser a moment, and the screen needs its heading until then.
        yield* places.pipe(
          Stream.filter(({ path }) => !isHere(path)),
          Stream.take(1),
          Stream.runForEach(() => Effect.sync(() => forgetQueryValue(read))),
          Effect.forkIn(scope, { startImmediately: true }),
        );
        yield* leave(isHere, home, { unguarded: true });
      });
    }),
  );
}
