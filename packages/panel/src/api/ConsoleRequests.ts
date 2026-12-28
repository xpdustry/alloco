import { Ids } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import { Command } from "effect/ui";

const Ask = Schema.Struct({ unitId: Ids.UnitId, ask: Schema.Literals(["older", "tail"]) });

/** What the views of a console ask of its open feed. */
export class ConsoleAsks extends Context.Service<ConsoleAsks, PubSub.PubSub<typeof Ask.Type>>()(
  "panel/ConsoleAsks",
) {
  static readonly layer = Layer.effect(ConsoleAsks, PubSub.unbounded<typeof Ask.Type>());
}

/** `older` loads the page before the oldest line. `tail` lets go of what was read back. */
export class AskConsole extends Command.Service<AskConsole>()("panel/AskConsole", {
  args: Ask.fields,
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = AskConsole.toLayer(
    Effect.map(ConsoleAsks, (asks) => (ask) => PubSub.publish(asks, ask).pipe(Effect.asVoid)),
  );
}

export const consoleAsksLayer = AskConsole.layer.pipe(Layer.provideMerge(ConsoleAsks.layer));
