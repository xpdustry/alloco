import { Catalog } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";

import { ALLOWED, type Gate } from "../account/shared/accessGates.ts";
import { FileTextEditor } from "../files/FileTextEditor.ts";
import { CheckRecipeYaml } from "../projects/projectsRecipesApi.ts";
import { Button } from "../ui/Button.ts";
import { Callout } from "../ui/Callout.ts";
import { Card } from "../ui/Card.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { FoldPanel } from "../ui/Fold.ts";
import { plural } from "../ui/format.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Glide } from "../ui/Glide.ts";
import { GroupHead } from "../ui/Group.ts";
import { fileInputRef, HiddenFileInput, openFileInput } from "../ui/HiddenFileInput.ts";
import { Icon } from "../ui/Icons.ts";
import { Problem } from "../ui/problem.ts";
import { UnsavedGuard } from "../ui/UnsavedGuard.ts";
import {
  additionOf,
  answerOf,
  type EditorView,
  isBlank,
  isThere,
  NOTHING_TYPED,
  pathOfSheet,
  plainSheet,
  problemReaders,
  type RecipeEdit,
  RecipeEditorMessage as Message,
  RecipeEditorModel,
  type Sheet,
  sheetOf,
} from "./recipeEditorModel.ts";
import { RefusedEdit } from "./RecipeFields.ts";
import { FocusField, FocusRow } from "./recipeFocus.ts";
import { RecipeOutline, RecipeSheet } from "./RecipeOutline.ts";
import { listEdit, variableNamesOf } from "./recipeParts.ts";
import { type Review, RecipeReview } from "./RecipeReview.ts";
import { creationProblemsOf, documentProblemsOf, renamedTo, slugProblemOf } from "./recipeRules.ts";
import type { RecipeProblemAt } from "./recipeSchema.ts";
import {
  argsOf,
  type Draft,
  draftOf,
  edited,
  isCovered,
  isRefusal,
  keyOf,
  listAt,
  move,
  type Op,
  type Path,
  remove,
  rename,
  textAt,
  usesCrlf,
} from "./recipeText.ts";

const RecipeFile = fileInputRef("RecipeFile");
const MAX_FILE = 256 * 1024;

const Base = Schema.Struct({
  number: Schema.Finite,
  revision: Catalog.Recipe.fields.revision,
  slugs: Schema.Array(Schema.String),
  name: Schema.String,
});

const Props = Schema.Struct({
  /** The accessible name of the YAML editor. */
  label: Schema.String,
  /** The saved YAML: empty for a recipe that is not saved yet. */
  saved: Schema.String,
  /** The saved revision under the draft. Null for a recipe that is not saved yet. */
  base: Schema.NullOr(Base),
  /** What a new recipe starts as. */
  start: Schema.String,
  /** The node's problems with the start, when it already has them. */
  seed: Schema.NullOr(Schema.Array(Catalog.RecipeProblem)),
  readOnly: Schema.Boolean,
  /** False while another section stands in front of the editor. */
  shown: Schema.Boolean,
  saving: Schema.Boolean,
  problem: Schema.NullOr(Problem),
  description: Schema.String,
  copied: Schema.Array(Schema.String),
  note: Schema.NullOr(Schema.String),
});
type Props = typeof Props.Type;

const RecipeEditorEvents = UiSchema.TaggedEnum({
  Moved: { dirty: Schema.Boolean, name: Schema.String },
  Submitted: {
    yaml: Schema.String,
    slug: Schema.String,
    /** Null when saving leaves the recipe's name in the catalogue alone. */
    name: Schema.NullOr(Schema.String),
    revision: Schema.NullOr(Catalog.Recipe.fields.revision),
  },
});

const ReadRecipeFile = Command.make("ReadRecipeFile", { args: { file: Schema.File } }, ({ file }) =>
  file.size > MAX_FILE
    ? Effect.succeed(Message.CouldNotRead({ why: "Choose a YAML file of 256 KiB or less." }))
    : Effect.match(
        Effect.tryPromise({ try: () => file.text(), catch: () => "unreadable" as const }),
        {
          onSuccess: (text) => Message.ReadFile({ text }),
          onFailure: () => Message.CouldNotRead({ why: "Could not read this file." }),
        },
      ),
);

const checkWithNode = (yaml: string) =>
  CheckRecipeYaml.make({ yaml }).pipe(
    Command.match({
      onSuccess: ({ problems }) => Message.CheckedByNode({ yaml, problems }),
      onFailure: () => Message.CheckFailed({ yaml }),
    }),
  );

const textIn = ({ edit }: RecipeEditorModel, props: Props) => edit?.text ?? props.saved;
const draftIn = (model: RecipeEditorModel, props: Props) => draftOf(textIn(model, props));
const isFormable = (draft: Draft) => draft.parseProblem === null && draft.yamlOnly === null;

const isBehind = ({ edit }: RecipeEditorModel, { base }: Props) =>
  edit !== null && base !== null && edit.number < base.number;

const NO_EDIT: typeof RecipeEdit.Type = { base: "", number: 0, revision: null, text: "" };

const editOn = ({ saved, base }: Props, text: string): typeof RecipeEdit.Type =>
  base === null
    ? { ...NO_EDIT, text }
    : { base: saved, number: base.number, revision: base.revision, text };

/** Going back to the saved text ends the edit, unless a newer revision was saved under it. */
const withText = (model: RecipeEditorModel, props: Props, text: string): RecipeEditorModel => ({
  ...model,
  refused: null,
  edit:
    props.base !== null && text === props.saved && !isBehind(model, props)
      ? null
      : { ...(model.edit ?? editOn(props, text)), text },
});

const isMade = (before: RecipeEditorModel, after: RecipeEditorModel) =>
  before.refusals === after.refusals;

const changed = (
  model: RecipeEditorModel,
  props: Props,
  path: Path,
  ops: ReadonlyArray<Op>,
): RecipeEditorModel => {
  if (props.readOnly) return model;
  const text = textIn(model, props);
  const next = edited(draftOf(text), ops);
  const touched = model.touched === "all" ? model.touched : [...model.touched, path];
  if (isRefusal(next))
    return {
      ...model,
      touched,
      refused: { text, why: next.refused },
      refusals: model.refusals + 1,
    };
  return next.text === text
    ? { ...model, touched }
    : { ...withText(model, props, next.text), touched };
};

const isLongDefault = (root: Draft["root"], sheet: Sheet) =>
  sheet.kind === "variable" && textAt(root, ["variables", `${sheet.at}`, "default"]).includes("\n");

const showing = (
  model: RecipeEditorModel,
  props: Props,
  sheet: Sheet,
  jump: Path | null = null,
): RecipeEditorModel => ({
  ...model,
  sheet,
  sheetOpen: true,
  jump,
  marks: false,
  typed: { ...NOTHING_TYPED, long: isLongDefault(draftIn(model, props).root, sheet) },
});

/** Renames the variable to what its name field holds, or puts the field back. */
const withName = (model: RecipeEditorModel, props: Props): RecipeEditorModel => {
  const { sheet, typed } = model;
  if (typed.name === null || sheet?.kind !== "variable") return model;
  const from = `${sheet.at}`;
  const to = typed.name;
  const settled = { ...model, typed: { ...typed, name: null } };
  if (to === from || to === "" || variableNamesOf(draftIn(model, props).root).includes(to))
    return settled;
  const next = changed(settled, props, ["variables", to], [rename(["variables"], from, to)]);
  return isMade(settled, next) ? { ...next, sheet: { ...sheet, at: to } } : next;
};

/** An item added and left blank goes back out, with the exact text from before when nothing else changed. */
const withoutBlank = (model: RecipeEditorModel, props: Props): RecipeEditorModel => {
  const { sheet } = model;
  const { root, text } = draftIn(model, props);
  if (sheet === null || sheet.added === null || !isBlank(root, sheet)) return model;
  const path = pathOfSheet(sheet);
  return text === sheet.added.after
    ? withText(model, props, sheet.added.before)
    : changed(model, props, path.slice(0, 1), [remove(path, true)]);
};

/** Closes a sheet whose item went, such as when the YAML changed under it. */
const withoutGone = (model: RecipeEditorModel, props: Props): RecipeEditorModel =>
  model.sheet !== null && !isThere(draftIn(model, props).root, model.sheet)
    ? { ...model, sheet: null, sheetOpen: false, jump: null, typed: NOTHING_TYPED }
    : model;

const pageProblemsOf = (draft: Draft, props: Props): ReadonlyArray<RecipeProblemAt> => {
  if (props.base === null) return creationProblemsOf(draft.root);
  const message = slugProblemOf(draft.root["slug"], props.base.slugs);
  return message === null ? [] : [{ path: ["slug"], message }];
};

const isAskable = (model: RecipeEditorModel, props: Props) =>
  !props.readOnly &&
  (props.base === null || model.edit !== null) &&
  documentProblemsOf(draftIn(model, props)).length === 0;

const checkOf = (model: RecipeEditorModel, props: Props): Review["check"] => {
  if (!isAskable(model, props)) return "idle";
  const text = textIn(model, props);
  if (model.answer?.text === text) return "checked";
  return model.failed === text ? "failed" : "checking";
};

const uniqueProblems = (problems: ReadonlyArray<RecipeProblemAt>) => [
  ...new Map(
    problems.map((problem) => [`${keyOf(problem.path)}:${problem.message}`, problem] as const),
  ).values(),
];

/** The node's word on a field shows rather than the page's own. */
const mergedProblems = (
  draft: Draft,
  props: Props,
  node: ReadonlyArray<RecipeProblemAt>,
): ReadonlyArray<RecipeProblemAt> =>
  uniqueProblems([
    ...documentProblemsOf(draft),
    ...pageProblemsOf(draft, props).filter(
      ({ path }) => !node.some((each) => keyOf(each.path) === keyOf(path)),
    ),
    ...node,
  ]);

const stateOf = (model: RecipeEditorModel, props: Props) => {
  const draft = draftIn(model, props);
  const check = checkOf(model, props);
  const answered = model.answer?.problems ?? [];
  const current = model.answer?.text === draft.text ? answered : [];
  const last = check === "checking" ? answered : current;
  return {
    draft,
    check,
    formable: isFormable(draft),
    blocking: mergedProblems(draft, props, current),
    ...problemReaders({
      root: draft.root,
      touched: model.touched,
      readOnly: props.readOnly,
      shown: mergedProblems(draft, props, last),
    }),
  };
};

const isDirty = (model: RecipeEditorModel, props: Props) =>
  props.base === null ? textIn(model, props) !== model.start : model.edit !== null;

const FORM = { icon: "book", title: "Recipe" } as const;
const YAML = { icon: "code", title: "YAML" } as const;

type H = Html.H<Message>;

const QUESTIONS = {
  discard: {
    title: "Discard this recipe?",
    description: "It has not been saved.",
    confirmLabel: "Discard recipe",
  },
  changes: {
    title: "Discard unsaved changes?",
    description: "Your changes to this recipe have not been saved.",
    confirmLabel: "Discard changes",
  },
};

const words = (h: H, label: string, rest: string) => [
  h.span(label, h.span.class("@max-sm/group:sr-only").children(` ${rest}`)),
];

const Behind = (h: H, number: number) =>
  h.div.key("behind").children(
    Callout(h, {
      tone: "warning",
      title: `Revision #${number} was saved while you were editing`,
      children: ["Copy your changes from the YAML before you load it."],
      actions: [
        Button(h, {
          size: "sm",
          variant: "ghost",
          onPress: Message.ConfirmedDiscard(),
          children: ["Load latest"],
        }),
      ],
    }),
  );

const DocumentProblems = (h: H, messages: ReadonlyArray<string>) =>
  h.div.key("document").children(
    Callout(h, {
      tone: "danger",
      raised: true,
      title: "This recipe has problems",
      children: [
        h.ul
          .class("flex flex-col gap-1")
          .children(messages.map((message) => h.li.key(message).children(message))),
      ],
    }),
  );

const Status = (
  h: H,
  {
    created,
    edited,
    check,
    problems,
  }: {
    readonly created: boolean;
    readonly edited: boolean;
    readonly check: ReturnType<typeof stateOf>["check"];
    readonly problems: number;
  },
) =>
  h.span
    .attr("role", "status")
    .class("flex min-w-0 flex-wrap items-center gap-x-2")
    .children(
      edited
        ? h.span
            .class("text-warning-foreground")
            .children(created ? "Not saved yet" : "Unsaved changes")
        : "Saved",
      check === "checking" ? h.span("Checking…") : null,
      check === "failed"
        ? h.span("Could not check with the node. It checks again when you save.")
        : null,
      problems === 0
        ? null
        : h.span.class("text-destructive-foreground").children(plural(problems, "problem")),
    );

const OpenRecipeFile = (h: H, unreadable: string | null) =>
  h.span
    .key("open")
    .class("contents")
    .children(
      HiddenFileInput(h, {
        of: RecipeFile,
        label: "Recipe file",
        accept: ".yaml,.yml",
        onPick: ([file]) => (file === undefined ? undefined : Message.PickedFile({ file })),
      }),
      Button(h, {
        onPress: Message.ClickedOpenFile(),
        children: [Icon(h, "upload"), ...words(h, "Open", "file")],
      }),
      unreadable === null
        ? null
        : h.span
            .attr("role", "alert")
            .class("text-xs text-destructive-foreground")
            .children(unreadable),
    );

const denied = (reason: string): Gate => ({
  state: "denied",
  allowed: false,
  reason,
  missing: [],
});

const formGate = ({ draft, formable }: ReturnType<typeof stateOf>, unshown: boolean): Gate => {
  if (draft.parseProblem !== null) return denied("Fix the YAML first.");
  if (!formable) return denied(draft.yamlOnly ?? "Only the YAML can hold this recipe.");
  return unshown ? denied("The form cannot show this recipe. Edit it as YAML.") : ALLOWED;
};

const ModeToggle = (h: H, yaml: boolean, toForm: Gate) =>
  GatedButton(h, {
    key: "mode",
    props: {
      label: yaml ? "Form" : "YAML",
      labelClass: "@max-sm/group:sr-only",
      icon: yaml ? "sliders" : "code",
      gate: yaml ? toForm : ALLOWED,
    },
    onEmit: { Pressed: () => Message.PickedMode({ mode: yaml ? "form" : "yaml" }) },
  });

const YamlCard = (
  h: H,
  { text, yamlOnly, parseProblem }: Draft,
  { label, readOnly }: { readonly label: string; readonly readOnly: boolean },
  problemId: string,
) =>
  Card(h, "phone:grow")
    .key("yaml")
    .children(
      yamlOnly === null || parseProblem !== null
        ? null
        : h.p
            .key("yaml-only")
            .class("border-b px-4 py-2 text-xs text-muted-foreground")
            .children(yamlOnly),
      parseProblem === null
        ? null
        : h.div
            .key("problem")
            .id(problemId)
            .attr("role", "alert")
            .class("border-b px-4 py-2 text-xs wrap-anywhere text-muted-foreground")
            .children(
              h.p
                .class("text-destructive-foreground")
                .children(
                  `${parseProblem.line === null ? "" : `Line ${parseProblem.line}: `}${parseProblem.message}`,
                ),
              h.p("Fix it to go back to the form."),
            ),
      h.div
        .key("text")
        .class("flex h-128 min-h-0 flex-col editor-dense editor-plain phone:grow desk:h-160")
        .children(
          FileTextEditor(h, {
            key: "yaml",
            props: {
              text: text.replaceAll("\r\n", "\n"),
              filename: "recipe.yaml",
              label: label,
              describedBy: problemId,
              readOnly,
            },
            onEmit: {
              Edited: (edit) => Message.TypedYaml({ text: edit.text }),
              ChangedHistory: () => undefined,
              ChangedMatches: () => undefined,
              RequestedSave: () => Message.ClickedReview(),
              RequestedFind: () => undefined,
            },
          }),
        ),
    );

const EditorHead = (
  h: H,
  id: string,
  {
    state,
    yaml,
    unshown,
    edited,
    unreadable,
  }: {
    readonly state: ReturnType<typeof stateOf>;
    readonly yaml: boolean;
    readonly unshown: boolean;
    readonly edited: boolean;
    readonly unreadable: string | null;
  },
  { base, readOnly }: { readonly base: unknown; readonly readOnly: boolean },
) => {
  const { check, visible } = state;
  const created = base === null;
  return GroupHead(h, {
    id,
    ...(yaml ? YAML : FORM),
    about: [
      readOnly ? "Read-only" : Status(h, { created, edited, check, problems: visible.length }),
      FoldPanel(h, {
        key: "yaml",
        open: yaml && !readOnly,
        children: [h.p("Form edits rewrite the YAML. Only the comment at the top is kept.")],
      }),
    ],
    actions: [
      yaml && created && !readOnly ? OpenRecipeFile(h, unreadable) : null,
      ModeToggle(h, yaml, formGate(state, unshown)),
      edited && !created && !readOnly
        ? Button(h, {
            variant: "ghost",
            onPress: Message.ClickedDiscard(),
            children: [Icon(h, "undo"), h.span.class("@max-sm/group:sr-only").children("Discard")],
          })
        : null,
      edited && !readOnly
        ? Button(h, {
            variant: "default",
            onPress: Message.ClickedReview(),
            children: words(h, "Review", created ? "and create" : "and save"),
          })
        : null,
    ],
  });
};

const Dialogs = (
  h: H,
  { discarding, replacing }: Pick<RecipeEditorModel, "discarding" | "replacing">,
) => [
  ConfirmDialog(h, {
    key: "discard",
    props: {
      open: discarding,
      title: "Discard unsaved changes?",
      description: "Your changes to this recipe have not been saved.",
      confirmLabel: "Discard changes",
      cancelLabel: "Keep editing",
      pending: false,
      problem: null,
    },
    onEmit: {
      Confirmed: () => Message.ConfirmedDiscard(),
      Closed: () => Message.ClosedDiscard(),
    },
  }),
  ConfirmDialog(h, {
    key: "replace",
    props: {
      open: replacing !== null,
      title: "Replace this draft?",
      description: "Opening this file replaces the YAML you have here.",
      confirmLabel: "Replace draft",
      cancelLabel: "Keep editing",
      pending: false,
      problem: null,
    },
    onEmit: {
      Confirmed: () => Message.ConfirmedReplace(),
      Closed: () => Message.ClosedReplace(),
    },
  }),
];

const Guard = (h: H, model: RecipeEditorModel, props: Props, text: string) => {
  const { base } = props;
  const landed = base === null && model.sent === text && props.problem === null && !props.saving;
  const unsaved = isDirty(model, props) && !landed;
  return UnsavedGuard(h, {
    key: "guard",
    props: {
      unsaved: unsaved ? (base?.name ?? "this recipe") : null,
      saving: props.saving,
      ...(props.saving
        ? {}
        : {
            question: base === null ? QUESTIONS.discard : QUESTIONS.changes,
          }),
    },
  });
};

const reviewOf = (
  model: RecipeEditorModel,
  props: Props,
  state: ReturnType<typeof stateOf>,
  overtaken: number | null,
) => {
  const { base } = props;
  const { draft } = state;
  return {
    open: model.reviewing,
    created: base === null,
    base: model.edit?.base ?? props.saved,
    text: draft.text,
    root: draft.root,
    problems: state.blocking,
    check: state.check,
    yamlOpen: model.yamlOpen,
    submitLabel: base === null ? "Create recipe" : `Save revision ${base.number + 1}`,
    saving: props.saving,
    problem: props.problem,
    blocked:
      overtaken !== null
        ? `Revision #${overtaken} was saved while you were editing. Copy your changes, then load it.`
        : null,
    description: props.description,
    copied: props.copied,
    note: props.note,
  };
};

export const RecipeEditor = Html.component({
  name: "RecipeEditor",
  props: Props,
  model: RecipeEditorModel,
  message: Message,
  events: RecipeEditorEvents,
}).make({
  init: ($) => {
    const { props } = $;
    const created = props.base === null;
    const model: RecipeEditorModel = {
      edit: created ? editOn(props, props.start) : null,
      start: props.start,
      sent: null,
      touched: created && props.seed === null ? [] : "all",
      mode: isFormable(draftOf(created ? props.start : props.saved)) ? "form" : "yaml",
      answer: props.seed === null ? null : answerOf(props.start, props.seed),
      failed: null,
      refused: null,
      refusals: 0,
      sheet: null,
      sheetOpen: false,
      jump: null,
      typed: NOTHING_TYPED,
      marks: false,
      reviewing: false,
      yamlOpen: null,
      discarding: false,
      replacing: null,
      unreadable: null,
    };
    return checkOf(model, props) === "checking"
      ? $.set(model).run(checkWithNode(textIn(model, props)))
      : $.set(model);
  },
  onPropsChange: (props, previous) => {
    if (props.shown && !previous.shown) return Message.PickedMode({ mode: "form" });
    const finished = previous.saving && !props.saving && props.problem === null;
    return finished ||
      props.saved !== previous.saved ||
      props.readOnly !== previous.readOnly ||
      props.base?.revision !== previous.base?.revision
      ? Message.MovedProps({ finished })
      : undefined;
  },
  update: ($, message) => {
    const { model, props } = $;
    const settle = (next: RecipeEditorModel) => {
      const kept = withoutGone(next, props);
      const text = textIn(kept, props);
      if (text === textIn(model, props)) return $.set(kept);
      const moved = $.set(kept).emit(
        RecipeEditorEvents.Moved({
          dirty: isDirty(kept, props),
          name: textAt(draftOf(text).root, ["name"]).trim(),
        }),
      );
      return checkOf(kept, props) === "checking" ? moved.run(checkWithNode(text)) : moved;
    };
    const { sheet } = model;
    return Message.match(message, {
      Edited: ({ path, ops }) => settle(changed(model, props, path, ops)),
      TypedYaml: ({ text: typed }) => {
        const text =
          usesCrlf(textIn(model, props)) && !typed.includes("\r")
            ? typed.replaceAll("\n", "\r\n")
            : typed;
        return props.readOnly ? model : settle(withText(model, props, text));
      },
      CheckedByNode: ({ yaml, problems }) =>
        yaml === textIn(model, props) ? $.evolve({ answer: answerOf(yaml, problems) }) : model,
      CheckFailed: ({ yaml }) => $.evolve({ failed: yaml }),
      MovedProps: ({ finished }) => {
        const { edit, sent } = model;
        const { base, saved } = props;
        const kept: RecipeEditorModel = finished
          ? { ...model, reviewing: false, sent: null }
          : model;
        if (base === null) return $.set(finished ? model : kept);
        if (edit === null) {
          const placed = sheet !== null && typeof sheet.at === "number";
          return settle(placed ? { ...kept, sheet: null, sheetOpen: false } : kept);
        }
        if (edit.text === saved || (finished && edit.text === sent))
          return $.set(withoutGone({ ...kept, edit: null, refused: null }, props)).emit(
            RecipeEditorEvents.Moved({ dirty: false, name: base.name }),
          );
        const next: RecipeEditorModel =
          finished || edit.number === base.number
            ? { ...kept, edit: { ...edit, ...editOn(props, edit.text) } }
            : kept;
        return checkOf(next, props) === "checking"
          ? $.set(next).run(checkWithNode(edit.text))
          : $.set(next);
      },
      OpenedSheet: ({ sheet: next }) => $.set(showing(model, props, next)),
      AddedItem: ({ kind }) => {
        const before = draftIn(model, props);
        const { sheet: opened, at, item, op } = additionOf(before.root, kind);
        const next = changed(model, props, pathOfSheet(plainSheet(opened, at)), [op]);
        if (!isMade(model, next)) return settle(next);
        const added = { before: before.text, after: textIn(next, props), item };
        return settle(showing(next, props, plainSheet(opened, at, added)));
      },
      RemovedItem: () => {
        if (sheet === null) return model;
        const path = pathOfSheet(sheet);
        const next = changed(model, props, path.slice(0, 1), [remove(path)]);
        return isMade(model, next)
          ? settle({ ...next, sheet: null, sheetOpen: false, jump: null }).run(
              FocusRow.make({ path }).pipe(Command.asNoop),
            )
          : settle(next);
      },
      MovedStep: ({ to }) => {
        if (sheet === null) return model;
        const next = changed(model, props, ["install"], [move(["install"], Number(sheet.at), to)]);
        return settle(isMade(model, next) ? showing(next, props, plainSheet("step", to)) : next);
      },
      TypedName: ({ name }) => $.evolve({ typed: { ...model.typed, name } }),
      LeftName: () => settle(withName(model, props)),
      TypedCommand: ({ line }) => {
        const path = ["runtime", "cmd"];
        const saved = listAt(draftIn(model, props).root, path);
        const next = changed(model, props, path, listEdit(path, saved, argsOf(line)));
        return settle({ ...next, typed: { ...next.typed, command: line } });
      },
      LeftCommand: () => $.evolve({ typed: { ...model.typed, command: null } }),
      ChangedOptions: ({ rows }) => {
        if (sheet === null) return model;
        const path = [...pathOfSheet(sheet), "options"];
        const saved = listAt(draftIn(model, props).root, path);
        const kept = rows.filter((row) => row !== "");
        const next = changed(model, props, path, listEdit(path, saved, kept));
        return settle({ ...next, typed: { ...next.typed, options: rows } });
      },
      ToggledMarks: ({ open }) => $.evolve({ marks: open }),
      ClosedSheet: () => {
        if (sheet === null) return model;
        const named = withName(model, props);
        const path = pathOfSheet(named.sheet ?? sheet);
        return settle({
          ...withoutBlank(named, props),
          sheetOpen: false,
          jump: null,
          typed: { ...NOTHING_TYPED, long: model.typed.long },
        }).run(FocusRow.make({ path }).pipe(Command.asNoop));
      },
      PickedMode: ({ mode }) => {
        const next = withName(model, props);
        return settle({ ...next, mode, sheetOpen: false });
      },
      ClickedReview: () => {
        const next = withName(model, props);
        const reviewing = !props.readOnly && (props.base === null || next.edit !== null);
        return settle({ ...next, touched: "all", yamlOpen: null, reviewing });
      },
      ClosedReview: () => (props.saving ? model : $.evolve({ reviewing: false })),
      ToggledYaml: ({ open }) => $.evolve({ yamlOpen: open }),
      ClickedShow: ({ path }) => {
        const inYaml = path.length === 0 || !isCovered(path) || !isFormable(draftIn(model, props));
        const next = { ...model, touched: "all" as const, reviewing: false };
        return inYaml
          ? $.set({ ...next, mode: "yaml" })
          : $.set({ ...next, mode: "form" }).run(
              HtmlCommand.waitForPaint(() => Message.JumpedTo({ path })),
            );
      },
      JumpedTo: ({ path }) => {
        const target = sheetOf(path);
        return target === null
          ? model
          : $.set(showing(model, props, target, path)).run(
              FocusField.make({ path }).pipe(Command.asNoop),
            );
      },
      ClickedSave: () => {
        const { draft, blocking } = stateOf(model, props);
        if (blocking.length > 0 || isBehind(model, props) || props.saving) return model;
        const { slug, name } = draft.root;
        const { base } = props;
        return $.evolve({ sent: draft.text }).emit(
          RecipeEditorEvents.Submitted({
            yaml: draft.text,
            slug: typeof slug === "string" ? slug : "",
            name:
              base === null
                ? textAt({ name: name ?? "" }, ["name"]).trim()
                : renamedTo(model.edit?.base ?? props.saved, draft.text, base.name),
            revision: model.edit?.revision ?? null,
          }),
        );
      },
      ClickedDiscard: () => $.evolve({ discarding: true }),
      ClosedDiscard: () => $.evolve({ discarding: false }),
      ConfirmedDiscard: () =>
        settle({ ...model, edit: null, refused: null, discarding: false, reviewing: false }),
      ClickedOpenFile: () =>
        $.evolve({ unreadable: null }).run(openFileInput(RecipeFile, Message.OpenedFilePicker())),
      OpenedFilePicker: () => model,
      PickedFile: ({ file }) => $.run(ReadRecipeFile.make({ file })),
      ReadFile: ({ text }) =>
        textIn(model, props).trim() === ""
          ? settle(withText(model, props, text))
          : $.evolve({ replacing: text }),
      CouldNotRead: ({ why }) => $.evolve({ unreadable: why }),
      ClosedReplace: () => $.evolve({ replacing: null }),
      ConfirmedReplace: () =>
        model.replacing === null
          ? model
          : settle({ ...withText(model, props, model.replacing), replacing: null }),
    });
  },
  view: (h, model) => {
    const { props } = h;
    const { readOnly, base } = props;
    const created = base === null;
    const state = stateOf(model, props);
    const { draft, formable, visible } = state;
    const { parseProblem } = draft;
    const wantsForm = model.mode === "form" && formable;
    const edited = model.edit !== null;
    const overtaken = base !== null && isBehind(model, props) ? base.number : null;
    const refused = model.refused?.text === draft.text ? model.refused.why : null;
    const documentProblems = visible.filter(({ path }) => path.length === 0);
    const editor: EditorView = {
      draft,
      root: draft.root,
      created,
      readOnly,
      slugFixed: !created,
      refused,
      refusals: model.refusals,
      jump: model.jump,
      typed: model.typed,
      marks: model.marks,
      problemAt: state.problemAt,
      problemsUnder: state.problemsUnder,
    };
    const { sheet, sheetOpen } = model;
    const form = wantsForm
      ? Result.try(() => ({
          outline: RecipeOutline(h, editor),
          sheet: sheet === null ? null : RecipeSheet(h, editor, sheet, sheetOpen),
        }))
      : null;
    const shown = form !== null && Result.isSuccess(form) ? form.success : null;
    const yaml = shown === null;
    const unshown = form !== null && yaml;
    return h.div
      .class(
        "flex min-w-0 flex-col gap-4 phone:grow desk:gap-7",
        created && !yaml && "phone:pb-safe-2",
      )
      .attr("data-dockless", yaml || created ? "" : undefined)
      .on(
        "keydown",
        ({ key, ctrl, meta }) =>
          key.toLowerCase() === "s" && (ctrl || meta) && !readOnly
            ? Message.ClickedReview()
            : undefined,
        { preventDefault: true },
      )
      .children(
        Guard(h, model, props, draft.text),
        overtaken === null ? null : Behind(h, overtaken),
        documentProblems.length === 0 || parseProblem !== null
          ? null
          : DocumentProblems(
              h,
              documentProblems.map(({ message }) => message),
            ),
        yaml || sheetOpen ? null : RefusedEdit(h, refused),
        h.section
          .key("editor")
          .class("@container/group flex min-w-0 flex-col gap-3 phone:grow")
          .attr("aria-label", yaml ? "YAML" : "Recipe")
          .children(
            EditorHead(
              h,
              h.id("head"),
              { state, yaml, unshown, edited, unreadable: model.unreadable },
              props,
            ),
            Glide(h, {
              className: "flex flex-col phone:grow",
              content: h.div.class("flex min-w-0 flex-col phone:grow"),
              children: [
                shown === null ? YamlCard(h, draft, props, h.id("yaml-problem")) : shown.outline,
              ],
            }),
          ),
        shown?.sheet ?? null,
        readOnly ? null : RecipeReview(h, reviewOf(model, props, state, overtaken)),
        ...Dialogs(h, model),
      );
  },
});
