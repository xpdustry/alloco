import * as Effect from "effect/Effect";
import { Reactivity } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command } from "effect/ui";

import { EVERYTHING } from "./eventTopics.ts";

export class RetryReads extends Command.Service<RetryReads>()("panel/RetryReads", {
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = RetryReads.toLayer(
    Effect.map(
      Reactivity.Reactivity,
      ({ invalidate }) =>
        () =>
          invalidate([EVERYTHING]),
    ),
  );
}
