import { Catalog } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";

import { jsonText } from "../browser/jsonText.ts";
import { plainProblem } from "./recipeLabels.ts";
import { newVariableName, NEW_STEPS, type StepKind, STEP_KINDS } from "./recipeParts.ts";
import { hintAt, type RecipeProblemAt } from "./recipeSchema.ts";
import {
  type Draft,
  fitsAt,
  getIn,
  holds,
  isCovered,
  isObj,
  type Json,
  keyOf,
  listAt,
  Op,
  Path,
  push,
  set,
} from "./recipeText.ts";

const Added = Schema.Struct({ before: Schema.String, after: Schema.String, item: Schema.Json });

const SheetKind = Schema.Literals([
  "about",
  "container",
  "resources",
  "ready",
  "add-step",
  "variable",
  "port",
  "volume",
  "file",
  "step",
]);

const Sheet = Schema.Struct({
  kind: SheetKind,
  /** A variable's name, or an item's place in its list. */
  at: Schema.NullOr(Schema.Union([Schema.String, Schema.Finite])),
  /** Set while the sheet shows what opening it added, so closing it untouched takes it back out. */
  added: Schema.NullOr(Added),
});
export type Sheet = typeof Sheet.Type;

const LISTS = {
  variable: "variables",
  port: "ports",
  volume: "volumes",
  file: "managedFiles",
  step: "install",
} as const;
type ItemKind = keyof typeof LISTS;

const ITEMS: Readonly<Record<string, ItemKind>> = {
  variables: "variable",
  ports: "port",
  volumes: "volume",
  managedFiles: "file",
  install: "step",
};

const isItemKind = (kind: Sheet["kind"]): kind is ItemKind => kind in LISTS;

const PLACES: Readonly<Record<Exclude<Sheet["kind"], ItemKind>, Path>> = {
  about: ["name"],
  container: ["runtime"],
  resources: ["limits"],
  ready: ["readiness"],
  "add-step": ["install"],
};

export const pathOfSheet = ({ kind, at }: Sheet): Path =>
  isItemKind(kind) ? [LISTS[kind], at ?? 0] : PLACES[kind];

export const plainSheet = (
  kind: Sheet["kind"],
  at: Sheet["at"] = null,
  added: Sheet["added"] = null,
): Sheet => ({ kind, at, added });

const ABOUT = new Set(["slug", "name", "icon", "description", "notes", "kind"]);

/** The sheet that shows a field. Null when the form does not show it. */
export const sheetOf = ([head, second]: Path): Sheet | null => {
  const item = typeof head === "string" ? ITEMS[head] : undefined;
  if (item !== undefined)
    return typeof second === (item === "variable" ? "string" : "number")
      ? plainSheet(item, second ?? null)
      : null;
  if (head === "readiness") return plainSheet("ready");
  if (head === "runtime") return plainSheet("container");
  if (head === "limits" || head === "architectures") return plainSheet("resources");
  return ABOUT.has(String(head)) ? plainSheet("about") : null;
};

export const isThere = (root: Json, sheet: Sheet) =>
  !isItemKind(sheet.kind) || getIn(root, pathOfSheet(sheet)) !== undefined;

export const isFormed = (root: Json, sheet: Sheet) => {
  const path = sheet.kind === "about" ? [] : pathOfSheet(sheet);
  const value = getIn(root, path);
  return (
    fitsAt(root, path) &&
    (value === undefined ||
      value === null ||
      isObj(value) ||
      (sheet.kind === "add-step" && Array.isArray(value)))
  );
};

/** Whether an added item still lacks something to fill in and was not changed since. */
export const isBlank = (root: Json, sheet: Sheet) => {
  if (sheet.added === null) return false;
  const value = jsonText(getIn(root, pathOfSheet(sheet)));
  if (sheet.kind === "variable") return sheet.added.item === sheet.at && value === "{}";
  const item = jsonText(sheet.added.item);
  return value === item && item.includes('""');
};

const NEW_ITEMS: Readonly<Record<"port" | "volume" | "file", (index: number) => Json>> = {
  port: (index) => ({ name: index === 0 ? "game" : `port-${index + 1}`, containerPort: "" }),
  volume: (index) =>
    index === 0 ? { name: "data", target: "/data" } : { name: `data-${index + 1}`, target: "" },
  file: () => ({ target: "", content: "" }),
};

const NewItem = Schema.Literals(["variable", "port", "volume", "file", ...STEP_KINDS]);
export type NewItem = typeof NewItem.Type;

const isStep = (kind: NewItem): kind is StepKind => kind in NEW_STEPS;

export const additionOf = (root: Draft["root"], kind: NewItem) => {
  if (kind === "variable") {
    const name = newVariableName(root);
    return { sheet: "variable", at: name, item: name, op: set(["variables", name], {}) } as const;
  }
  const sheet = isStep(kind) ? "step" : kind;
  const list = LISTS[sheet];
  const at = listAt(root, [list]).length;
  const item = isStep(kind) ? NEW_STEPS[kind] : NEW_ITEMS[kind](at);
  return { sheet, at, item, op: push([list], item) } as const;
};

const Answer = Schema.Struct({
  text: Schema.String,
  problems: Schema.Array(Catalog.RecipeProblem),
});

export const answerOf = (text: string, problems: ReadonlyArray<RecipeProblemAt>) => ({
  text,
  problems: problems.map(({ path, message }) => ({ path, message: plainProblem(message) })),
});

export const RecipeEdit = Schema.Struct({
  /** The YAML the edit started from: empty for a recipe that is not saved yet. */
  base: Schema.String,
  number: Schema.Finite,
  revision: Schema.NullOr(Catalog.Recipe.fields.revision),
  text: Schema.String,
});

/** What a sheet's fields hold beyond the recipe's own text, such as a name being typed. */
const Typed = Schema.Struct({
  name: Schema.NullOr(Schema.String),
  command: Schema.NullOr(Schema.String),
  options: Schema.NullOr(Schema.Array(Schema.String)),
  /** Whether the default had several lines when the sheet opened. */
  long: Schema.Boolean,
});
export type Typed = typeof Typed.Type;

export const NOTHING_TYPED: Typed = { name: null, command: null, options: null, long: false };

export const RecipeEditorModel = Schema.Struct({
  edit: Schema.NullOr(RecipeEdit),
  /** What a new recipe started as, whatever its source becomes later. */
  start: Schema.String,
  sent: Schema.NullOr(Schema.String),
  touched: Schema.Union([Schema.Literal("all"), Schema.Array(Path)]),
  mode: Schema.Literals(["form", "yaml"]),
  answer: Schema.NullOr(Answer),
  failed: Schema.NullOr(Schema.String),
  refused: Schema.NullOr(Schema.Struct({ text: Schema.String, why: Schema.String })),
  refusals: Schema.Finite,
  sheet: Schema.NullOr(Sheet),
  sheetOpen: Schema.Boolean,
  jump: Schema.NullOr(Path),
  typed: Typed,
  marks: Schema.Boolean,
  reviewing: Schema.Boolean,
  yamlOpen: Schema.NullOr(Schema.Boolean),
  discarding: Schema.Boolean,
  replacing: Schema.NullOr(Schema.String),
  unreadable: Schema.NullOr(Schema.String),
});
export type RecipeEditorModel = typeof RecipeEditorModel.Type;

export const RecipeEditorMessage = UiSchema.TaggedEnum({
  Edited: { path: Path, ops: Schema.Array(Op) },
  TypedYaml: { text: Schema.String },
  CheckedByNode: { yaml: Schema.String, problems: Schema.Array(Catalog.RecipeProblem) },
  CheckFailed: { yaml: Schema.String },
  MovedProps: { finished: Schema.Boolean },
  OpenedSheet: { sheet: Sheet },
  AddedItem: { kind: NewItem },
  RemovedItem: {},
  MovedStep: { to: Schema.Finite },
  TypedName: { name: Schema.String },
  LeftName: {},
  TypedCommand: { line: Schema.String },
  LeftCommand: {},
  ChangedOptions: { rows: Schema.Array(Schema.String) },
  ToggledMarks: { open: Schema.Boolean },
  ClosedSheet: {},
  PickedMode: { mode: Schema.Literals(["form", "yaml"]) },
  ClickedReview: {},
  ClosedReview: {},
  ToggledYaml: { open: Schema.Boolean },
  ClickedShow: { path: Path },
  JumpedTo: { path: Path },
  ClickedSave: {},
  ClickedDiscard: {},
  ClosedDiscard: {},
  ConfirmedDiscard: {},
  ClickedOpenFile: {},
  OpenedFilePicker: {},
  PickedFile: { file: Schema.File },
  ReadFile: { text: Schema.String },
  CouldNotRead: { why: Schema.String },
  ClosedReplace: {},
  ConfirmedReplace: {},
});
export type RecipeEditorMessage = typeof RecipeEditorMessage.Type;

/** What the outline and its fields read about the draft. */
export interface EditorView {
  readonly draft: Draft;
  readonly root: Draft["root"];
  readonly created: boolean;
  readonly readOnly: boolean;
  readonly slugFixed: boolean;
  readonly refused: string | null;
  readonly refusals: number;
  readonly jump: Path | null;
  readonly typed: Typed;
  readonly marks: boolean;
  readonly problemAt: (path: Path) => string | null;
  readonly problemsUnder: (path: Path) => ReadonlyArray<RecipeProblemAt>;
}

export const problemReaders = (options: {
  readonly root: Draft["root"];
  readonly touched: RecipeEditorModel["touched"];
  readonly readOnly: boolean;
  readonly shown: ReadonlyArray<RecipeProblemAt>;
}) => {
  const { root, touched, readOnly } = options;
  const isShown = (path: Path) =>
    touched === "all" || touched.some((each) => holds(each, path) || holds(path, each));
  const visible = options.shown.filter(({ path }) => isShown(path));
  return {
    visible,
    problemsUnder: (path: Path) => visible.filter((problem) => holds(path, problem.path)),
    problemAt: (path: Path) => {
      if (!isShown(path)) return null;
      const found = visible.find((problem) => keyOf(problem.path) === keyOf(path));
      return found?.message ?? (readOnly ? null : hintAt(root, path));
    },
  };
};

export const isShowable = (path: Path) =>
  path.length === 0 || !isCovered(path) || sheetOf(path) !== null;
