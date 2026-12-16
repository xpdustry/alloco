import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

const Issue = Schema.Struct({
  path: Schema.Array(Schema.Union([Schema.String, Schema.Int])),
  message: Schema.String,
});

export class RecipeInvalid extends Schema.TaggedError<RecipeInvalid>()("RecipeInvalid", {
  issues: Schema.Array(Schema.String),
  /** The same problems, each at its path in the document, when the document was read. */
  at: Schema.optionalKey(Schema.Array(Issue)),
}) {
  override get message() {
    return `invalid recipe:\n${Arr.join(
      Arr.map(this.issues, (issue) => `  - ${issue}`),
      "\n",
    )}`;
  }
}

export class RecipeValuesInvalid extends Schema.TaggedError<RecipeValuesInvalid>()(
  "RecipeValuesInvalid",
  { issues: Schema.Array(Schema.String) },
) {
  override get message() {
    return `invalid install values: ${Arr.join(this.issues, "; ")}`;
  }
}

export class RecipeStepFailed extends Schema.TaggedError<RecipeStepFailed>()("RecipeStepFailed", {
  step: Schema.String,
  reason: Schema.String,
  logs: Schema.String,
}) {
  override get message() {
    return `${this.step} failed (${this.reason}). Check the step log.`;
  }
}

export class RecipeSaveFailed extends Schema.TaggedError<RecipeSaveFailed>()("RecipeSaveFailed", {
  unitId: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `${this.unitId} did not confirm its save: ${this.reason}`;
  }
}

export class RecipeNotReady extends Schema.TaggedError<RecipeNotReady>()("RecipeNotReady", {
  unitId: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `${this.unitId} did not become ready: ${this.reason}`;
  }
}

export class RecipeWipeRefused extends Schema.TaggedError<RecipeWipeRefused>()(
  "RecipeWipeRefused",
  { volume: Schema.String, path: Schema.String, reason: Schema.String },
) {
  override get message() {
    return `refusing to wipe ${this.volume}:${this.path}: ${this.reason}`;
  }
}
