import { type Catalog, Ids } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command } from "effect/ui";

const Composer = Schema.Struct({ draft: Schema.String, sent: Schema.Array(Schema.String) });
type Composer = typeof Composer.Type;

const MAX_UNITS = 20;
const MAX_HISTORY = 50;

const EMPTY: Composer = { draft: "", sent: [] };

/** Drafts and sent commands stay in memory, because a command can hold a secret. */
class Composers extends Context.Service<Composers, Map<Ids.UnitId, Composer>>()("panel/Composers") {
  static readonly layer = Layer.sync(Composers, () => new Map());
}

export class ReadComposer extends Command.Service<ReadComposer>()("panel/ReadComposer", {
  args: { unitId: Ids.UnitId },
  success: Composer,
  error: Schema.Never,
}) {
  static readonly layer = ReadComposer.toLayer(
    Effect.map(
      Composers,
      (composers) =>
        ({ unitId }) =>
          Effect.sync(() => composers.get(unitId) ?? EMPTY),
    ),
  );
}

export class KeepComposer extends Command.Service<KeepComposer>()("panel/KeepComposer", {
  args: { unitId: Ids.UnitId, ...Composer.fields },
  success: Schema.Void,
  error: Schema.Never,
}) {
  static readonly layer = KeepComposer.toLayer(
    Effect.map(
      Composers,
      (composers) =>
        ({ unitId, draft, sent }) =>
          Effect.sync(() => {
            composers.delete(unitId);
            composers.set(unitId, { draft, sent });
            for (const oldest of composers.keys()) {
              if (composers.size <= MAX_UNITS) break;
              composers.delete(oldest);
            }
          }),
    ),
  );
}

export const composerLayer = Layer.mergeAll(ReadComposer.layer, KeepComposer.layer).pipe(
  Layer.provide(Composers.layer),
);

export const withSent = (sent: ReadonlyArray<string>, command: string) => [
  ...sent.slice(-(MAX_HISTORY - 1)),
  command,
];

interface RecallResult {
  readonly recall: number | null;
  readonly command: string;
  readonly stashed: string;
}

/**
 * Steps backward (`step < 0`) or forward (`step > 0`) through sent commands, preserving the
 * unsent draft while browsing history so stepping back to the newest slot restores it.
 */
export const recallStep = (
  sent: ReadonlyArray<string>,
  recall: number | null,
  draft: string,
  stashed: string,
  step: number,
): RecallResult | null => {
  if (sent.length === 0) return null;
  if (recall === null && step > 0) return null;
  const saved = recall === null ? draft : stashed;
  const current = recall ?? sent.length;
  const next = Math.min(Math.max(current + step, 0), sent.length);
  if (next === current) return null;
  return next === sent.length
    ? { recall: null, command: saved, stashed: "" }
    : { recall: next, command: sent[next] ?? "", stashed: saved };
};

export interface CommandChip {
  readonly label: string;
  readonly insert: string;
}

const NO_CHIPS: ReadonlyArray<CommandChip> = [];

/** Shipped recipes whose console commands are reliably known; chips only fill the draft, never send. */
const RECIPE_CHIPS: Readonly<Record<string, ReadonlyArray<CommandChip>>> = {
  mindustry: [
    { label: "status", insert: "status" },
    { label: "save", insert: "save" },
    { label: "say", insert: "say " },
  ],
  paper: [
    { label: "list", insert: "list" },
    { label: "tps", insert: "tps" },
    { label: "say", insert: "say " },
  ],
};

/** Returns quick-fill chips only when a server's recipe is a known shipped one. */
export const chipsForRecipe = (
  unit: Pick<Catalog.Unit, "recipeId">,
  recipes: ReadonlyArray<Pick<Catalog.Recipe, "id" | "slug">> | undefined,
): ReadonlyArray<CommandChip> => {
  if (unit.recipeId === null || recipes === undefined) return NO_CHIPS;
  const recipe = recipes.find((each) => each.id === unit.recipeId);
  if (recipe === undefined) return NO_CHIPS;
  return RECIPE_CHIPS[recipe.slug] ?? NO_CHIPS;
};
