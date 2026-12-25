import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command } from "effect/ui";

const Undone = Schema.Struct({ done: Schema.Boolean, title: Schema.String, detail: Schema.String });
type Undone = typeof Undone.Type;

type Undo = Effect.Effect<Undone, never, Command.FrameworkService>;

interface UndosShape {
  readonly offer: (id: string, undo: Undo) => void;
  readonly take: (id: string) => Undo | null;
}

const MISSING: Undone = {
  done: false,
  title: "Could not undo this change",
  detail: "Reload the page to see what changed.",
};

/** What each Undo on show does. It outlives the screen that made the change. */
export const Undos = Context.Reference<UndosShape>("panel/Undos", {
  defaultValue: () => {
    const offers = new Map<string, Undo>();
    return {
      offer: (id, undo) => {
        offers.set(id, undo);
      },
      take: (id) => {
        const undo = offers.get(id) ?? null;
        offers.delete(id);
        return undo;
      },
    };
  },
});

export const RunUndo = Command.make("RunUndo", { args: { id: Schema.String } }, ({ id }) =>
  Effect.flatMap(Undos, ({ take }) => take(id) ?? Effect.succeed(MISSING)),
);
