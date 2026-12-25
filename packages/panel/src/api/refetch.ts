import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command } from "effect/ui";

import { CursorSync } from "./CursorSync.ts";

export class RetryReads extends Command.Service<RetryReads>()("panel/RetryReads", {
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = RetryReads.toLayer(
    Effect.map(
      CursorSync,
      ({ retryAll }) =>
        () =>
          retryAll,
    ),
  );
}
