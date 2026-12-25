import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";

export const EditorFind = Schema.Struct({
  search: Schema.String,
  replace: Schema.String,
  caseSensitive: Schema.Boolean,
  regexp: Schema.Boolean,
  replacing: Schema.Boolean,
});
export type EditorFind = typeof EditorFind.Type;

export const EditorMatches = Schema.Struct({
  total: Schema.Finite,
  current: Schema.NullOr(Schema.Finite),
  more: Schema.Boolean,
  invalid: Schema.Boolean,
});
export type EditorMatches = typeof EditorMatches.Type;

export const EditorAction = Schema.Literals([
  "undo",
  "redo",
  "indent",
  "outdent",
  "type",
  "next",
  "previous",
  "replace",
  "replaceAll",
  "focus",
]);
export type EditorAction = typeof EditorAction.Type;

export const EditorStep = Schema.Struct({
  id: Schema.Finite,
  action: EditorAction,
  text: Schema.String,
});
export type EditorStep = typeof EditorStep.Type;

export const EditorEvent = UiSchema.TaggedEnum({
  Edited: { text: Schema.String },
  ChangedHistory: { undo: Schema.Boolean, redo: Schema.Boolean },
  ChangedMatches: { matches: EditorMatches },
  RequestedSave: {},
  RequestedFind: { search: Schema.String, replacing: Schema.Boolean },
});
export type EditorEvent = typeof EditorEvent.Type;

export const describeMatches = ({ total, current, more, invalid }: EditorMatches) => {
  if (invalid) return "Invalid";
  if (total === 0) return "No matches";
  return `${current ?? "?"} / ${total}${more ? "+" : ""}`;
};

export const EditorArgs = Schema.Struct({
  text: Schema.String,
  /** The file's path, which names the text and picks its language. */
  filename: Schema.String,
  /** Marks the `{{NAME}}` placeholders that the node fills in. */
  templated: Schema.optionalKey(Schema.Boolean),
  /** Names the text where its path does not. */
  label: Schema.optionalKey(Schema.String),
  /** The element that explains the text, such as what is wrong with it. */
  describedBy: Schema.optionalKey(Schema.String),
  /** Changes when the owner refused an edit, which puts its own text back. */
  refusals: Schema.optionalKey(Schema.Finite),
  readOnly: Schema.optionalKey(Schema.Boolean),
  wrap: Schema.optionalKey(Schema.Boolean),
  find: Schema.optionalKey(Schema.NullOr(EditorFind)),
  step: Schema.optionalKey(Schema.NullOr(EditorStep)),
});
export type EditorArgs = typeof EditorArgs.Type;
