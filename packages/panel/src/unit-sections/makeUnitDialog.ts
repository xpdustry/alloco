import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { expecting, withReceipts } from "../api/Receipts.ts";
import { Button } from "../ui/Button.ts";
import {
  type FieldWords,
  follow,
  type FormNotice,
  type Held,
  heldOf,
  openProblem,
} from "../ui/formDraft.ts";
import { Icon } from "../ui/Icons.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { CodedProblem, codedProblemOf, problemOf } from "../ui/problem.ts";
import { UnitFormDialog } from "./UnitFormDialog.ts";
import { fieldProblem, type FormField, FormFields } from "./unitFormSpec.ts";
import { isSaved, SaveStep } from "./unitSectionsApi.ts";

export const UnitDialogEvents = UiSchema.TaggedEnum({
  Closed: {
    saved: Schema.Boolean,
    /** Left to make something to pick here. What was typed is still there on the way back. */
    toMake: Schema.optionalKey(Schema.Boolean),
  },
});

export const makeUnitDialog = <
  Subject extends object,
  Draft extends object,
  Success,
  Failure,
  Requirements,
>(options: {
  readonly name: string;
  readonly subject: Schema.Codec<Subject, unknown>;
  readonly draft: Schema.Codec<Draft, unknown>;
  readonly title: (subject: Subject) => string;
  readonly description?: (subject: Subject) => string;
  readonly submitLabel: string | ((draft: Draft, subject: Subject) => string);
  readonly aside?: {
    readonly label: string;
    readonly draft: Draft;
    readonly shown: (subject: Subject) => boolean;
    readonly blocked: (subject: Subject) => boolean;
  };
  readonly words: FieldWords<Draft>;
  readonly nameOf: (subject: Subject) => string;
  readonly draftOf: (subject: Subject) => Draft;
  /** Whether the advanced settings start in view. */
  readonly unfolded?: (draft: Draft) => boolean;
  readonly fields: (draft: Draft, subject: Subject) => ReadonlyArray<FormField<Draft>>;
  readonly problemIn?: (draft: Draft, subject: Subject) => string | null;
  /** What to say of a change by someone else that the fields do not show. */
  readonly moved?: (latest: Subject, base: Subject) => FormNotice | null;
  /** What the open dialog follows, if some of the subject must stay as it was when it opened. */
  readonly freshen?: (base: Subject, latest: Subject) => Subject;
  readonly startsReady?: (subject: Subject) => boolean;
  readonly submit: (
    draft: Draft,
    subject: Subject,
    step: SaveStep,
  ) => Command.Unmatched<Success, Failure, Requirements, "Effect">;
  readonly done: (draft: Draft, subject: Subject, step: SaveStep) => string;
}) => {
  const Message = UiSchema.TaggedEnum({
    Opened: {},
    Edited: { draft: options.draft },
    ClickedSave: { step: SaveStep },
    ClickedAside: {},
    ClickedClose: {},
    ClickedMake: {},
    ToggledAdvanced: { open: Schema.Boolean },
    SucceededSave: { done: Schema.String },
    FailedSave: { problem: CodedProblem },
  });

  const seed = (subject: Subject) => {
    const draft = options.draftOf(subject);
    return {
      held: { base: subject, draft, notice: null },
      saving: null,
      besides: false,
      problem: null,
      submitted: false,
      unfolded: options.unfolded?.(draft) ?? false,
      making: false,
    };
  };

  const currentOf = (
    { held, submitted }: { readonly held: Held<Subject, Draft>; readonly submitted: boolean },
    latest: Subject,
  ) =>
    submitted
      ? held
      : follow(held, options.freshen?.(held.base, latest) ?? latest, {
          name: options.nameOf(latest),
          seed: options.draftOf,
          words: options.words,
          moved: options.moved,
        });

  const isDirty = (draft: Draft, base: Subject) => !Equal.equals(draft, options.draftOf(base));
  const problemIn = (draft: Draft, base: Subject) =>
    fieldProblem(options.fields(draft, base)) ?? options.problemIn?.(draft, base) ?? null;
  const isReady = (draft: Draft, base: Subject) =>
    (isDirty(draft, base) || options.startsReady?.(base) === true) &&
    problemIn(draft, base) === null;

  const sending = (held: Held<Subject, Draft>, step: SaveStep) => ({
    held: { ...held, notice: null },
    saving: step,
    problem: null,
    submitted: true,
  });

  const save = (draft: Draft, base: Subject, step: SaveStep) => {
    const done = options.done(draft, base, step);
    return options.submit(draft, base, step).pipe(
      Command.match({
        onSuccess: () => Message.SucceededSave({ done }),
        onFailure: (error) => Message.FailedSave({ problem: codedProblemOf(error) }),
      }),
    );
  };

  const definition = Html.component({
    name: options.name,
    props: Schema.Struct({
      open: Schema.Boolean,
      subject: options.subject,
      mayRestart: Schema.Boolean,
    }),
    model: Schema.Struct({
      held: heldOf(options.subject, options.draft),
      saving: Schema.NullOr(SaveStep),
      besides: Schema.Boolean,
      problem: Schema.NullOr(CodedProblem),
      submitted: Schema.Boolean,
      unfolded: Schema.Boolean,
      making: Schema.Boolean,
    }),
    message: Message,
    events: UnitDialogEvents,
  }).make({
    init: ($) => seed($.props.subject),
    onPropsChange: (props, previous) =>
      props.open && !previous.open ? Message.Opened() : undefined,
    update: ($, message) => {
      const { model, props } = $;
      return Message.match(message, {
        Opened: () => {
          if (model.saving !== null) return $.set(model);
          return $.set(model.making ? { ...model, making: false } : seed(props.subject));
        },
        ToggledAdvanced: ({ open }) => $.set({ ...model, unfolded: open }),
        ClickedMake: () =>
          $.set({ ...model, making: true }).emit(
            UnitDialogEvents.Closed({ saved: false, toMake: true }),
          ),
        Edited: ({ draft }) =>
          $.set(
            model.submitted
              ? model
              : { ...model, held: { ...currentOf(model, props.subject), draft }, problem: null },
          ),
        ClickedSave: ({ step }) => {
          const held = currentOf(model, props.subject);
          return model.submitted || !isReady(held.draft, held.base)
            ? $.set(model)
            : $.set({ ...model, ...sending(held, step), besides: false }).run(
                save(held.draft, held.base, step),
              );
        },
        ClickedAside: () => {
          const held = currentOf(model, props.subject);
          return model.submitted || options.aside === undefined || options.aside.blocked(held.base)
            ? $.set(model)
            : $.set({ ...model, ...sending(held, "save"), besides: true }).run(
                save(options.aside.draft, held.base, "save"),
              );
        },
        ClickedClose: () => $.set(model).emit(UnitDialogEvents.Closed({ saved: false })),
        SucceededSave: ({ done }) =>
          $.set({ ...model, saving: null })
            .send(ToastProvider, notice("success", done))
            .emit(UnitDialogEvents.Closed({ saved: true })),
        FailedSave: ({ problem }) =>
          isSaved(problem)
            ? $.set({ ...model, saving: null })
                .send(ToastProvider, failureNotice(problem.title, problemOf(problem)))
                .emit(UnitDialogEvents.Closed({ saved: true }))
            : $.set({ ...model, saving: null, submitted: false, problem }),
      });
    },
    subscriptions: ({ model }) => expecting([model.saving], () => model.saving !== null),
    view: (h, model) => {
      const { saving, submitted, problem } = model;
      const { base, draft, notice: said } = currentOf(model, h.props.subject);
      const settled = submitted && saving === null;
      const ready = !settled && isReady(draft, base);
      const fields = options.fields(draft, base);
      return UnitFormDialog(h, {
        key: options.name,
        open: h.props.open,
        title: options.title(base),
        ...(options.description === undefined ? {} : { description: options.description(base) }),
        saving: saving !== null,
        submitting: saving === "save" && !model.besides,
        ready: ready && saving !== "restart",
        submitLabel:
          typeof options.submitLabel === "string"
            ? options.submitLabel
            : options.submitLabel(draft, base),
        problem: openProblem(problem, model.held.base, base),
        notice: said,
        onSubmit: Message.ClickedSave({ step: "save" }),
        onClose: Message.ClickedClose(),
        fields: (dialog) => [
          FormFields(h, fields, {
            disabled: submitted,
            dialog,
            onEdit: (next) => Message.Edited({ draft: next }),
            onMake: Message.ClickedMake(),
            fold: {
              open: model.unfolded,
              onToggle: (open) => Message.ToggledAdvanced({ open }),
            },
          }),
        ],
        aside:
          options.aside?.shown(base) === true
            ? [
                Button(h, {
                  variant: "ghost",
                  className: "mr-auto text-muted-foreground",
                  loading: saving !== null && model.besides,
                  disabled: submitted || options.aside.blocked(base),
                  onPress: Message.ClickedAside(),
                  children: [options.aside.label],
                }),
              ]
            : [],
        actions: h.props.mayRestart
          ? [
              Button(h, {
                variant: "outline",
                loading: saving === "restart",
                disabled: !ready || saving === "save",
                onPress: Message.ClickedSave({ step: "restart" }),
                children: [Icon(h, "restart"), "Save & restart"],
              }),
            ]
          : [],
      });
    },
  });
  return { definition: definition.pipe(withReceipts), Message };
};
