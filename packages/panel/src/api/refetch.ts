import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command, Query } from "effect/ui";

import { FleetTag } from "./changes.ts";
import { CursorSync } from "./CursorSync.ts";

export class RetryReads extends Command.Service<RetryReads>()("panel/RetryReads", {
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = RetryReads.toLayer(
    Effect.gen(function* () {
      const { retryAll } = yield* CursorSync;
      const cache = yield* Query.Cache;
      return () => Effect.andThen(retryAll, cache.invalidate(FleetTag));
    }),
  );
}
