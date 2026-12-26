import { Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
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
      const { leave } = yield* Navigation;
      const cache = yield* Query.Cache;
      return Effect.fnUntraced(function* ({ unitId, home }) {
        const read = yield* GetUnit.peek({ params: { unitId } }).pipe(
          Effect.provideService(Query.Cache, cache),
        );
        yield* leave((location) => location.includes(unitId), home, { unguarded: true });
        // Only now, as the screen being left would lose its heading.
        forgetQueryValue(read);
      }, Effect.uninterruptible);
    }),
  );
}
