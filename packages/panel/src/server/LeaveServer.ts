import { Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command } from "effect/ui";

import { GetUnit } from "../api/queries.ts";
import { leaveDeleted } from "../navigation/leaveDeleted.ts";

export class LeaveServer extends Command.Service<LeaveServer>()("panel/LeaveServer", {
  args: { unitId: Ids.UnitId, home: Schema.String },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = LeaveServer.toLayer(
    Effect.map(
      leaveDeleted,
      (leave) =>
        ({ unitId, home }) =>
          leave(unitId, home, GetUnit.peek({ params: { unitId } })),
    ),
  );
}
