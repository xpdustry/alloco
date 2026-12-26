import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { expecting, Receipts } from "../api/Receipts.ts";
import { Button } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { problemOf } from "../ui/problem.ts";
import { rebaseDraft, rebasedNotice } from "./unitDraftRebase.ts";
import { UnitFormDialog } from "./UnitFormDialog.ts";
import { fieldProblem, type FormField, FormFields } from "./unitFormSpec.ts";
import { CodedProblem, codedProblemOf, isSaved, isStale, SaveStep } from "./unitSectionsApi.ts";

const DialogNotice = Schema.Struct({ title: Schema.String, detail: Schema.String });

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
  readonly words: { readonly [Field in keyof Draft]: string };
  readonly nameOf: (subject: Subject) => string;
  readonly draftOf: (subject: Subject) => Draft;
  /** Whether the advanced settings start in view. */
  readonly unfolded?: (draft: Draft) => boolean;
  readonly fields: (draft: Draft, subject: Subject) => ReadonlyArray<FormField<Draft>>;
  readonly problemIn?: (draft: Draft, subject: Subject) => string | null;
  readonly revisionOf: (subject: Subject) => number | null;
  /** What to say when someone else saved while this dialog was open. */
  readonly moved?: (latest: Subject) => typeof DialogNotice.Type;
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
    ChangedSubject: {},
    Edited: { draft: options.draft },
    ClickedSave: { step: SaveStep },
    ClickedAside: {},
    ClickedClose: {},
    ClickedMake: {},
    ToggledAdvanced: { open: Schema.Boolean },
    SucceededSave: { generation: Schema.Finite, done: Schema.String },
    FailedSave: { generation: Schema.Finite, problem: CodedProblem },
  });

  const currentOf = (base: Subject, latest: Subject) => options.freshen?.(base, latest) ?? base;

  const seed = (subject: Subject, generation: number) => ({
    generation,
    base: subject,
    draft: options.draftOf(subject),
    saving: null,
    besides: false,
    problem: null,
    rebased: null,
    submitted: false,
    unfolded: options.unfolded?.(options.draftOf(subject)) ?? false,
    making: false,
  });

  const isDirty = (draft: Draft, base: Subject) => !Equal.equals(draft, options.draftOf(base));
  const problemIn = (draft: Draft, base: Subject) =>
    fieldProblem(options.fields(draft, base)) ?? options.problemIn?.(draft, base) ?? null;
  const isReady = (draft: Draft, base: Subject) =>
    (isDirty(draft, base) || options.startsReady?.(base) === true) &&
    problemIn(draft, base) === null;
  const isMoved = (latest: Subject, base: Subject) =>
    options.revisionOf(latest) !== options.revisionOf(base);

  const rebasedOnto = (draft: Draft, base: Subject, latest: Subject) => {
    const merged = rebaseDraft(
      draft,
      options.draftOf(base),
      options.draftOf(latest),
      options.words,
    );
    return {
      base: latest,
      draft: merged.draft,
      problem: null,
      rebased: options.moved?.(latest) ?? rebasedNotice(options.nameOf(latest), merged.conflicts),
    };
  };

  const sending = (base: Subject, step: SaveStep) => ({
    base,
    saving: step,
    problem: null,
    rebased: null,
    submitted: true,
  });

  const save = (draft: Draft, base: Subject, step: SaveStep, generation: number) => {
    const done = options.done(draft, base, step);
    return options.submit(draft, base, step).pipe(
      Command.match({
        onSuccess: () => Message.SucceededSave({ generation, done }),
        onFailure: (error) => Message.FailedSave({ generation, problem: codedProblemOf(error) }),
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
      generation: Schema.Finite,
      base: options.subject,
      draft: options.draft,
      saving: Schema.NullOr(SaveStep),
      besides: Schema.Boolean,
      problem: Schema.NullOr(CodedProblem),
      rebased: Schema.NullOr(DialogNotice),
      submitted: Schema.Boolean,
      unfolded: Schema.Boolean,
      making: Schema.Boolean,
    }),
    message: Message,
    events: UnitDialogEvents,
  }).make({
    init: ($) => seed($.props.subject, 0),
    onPropsChange: (props, previous) => {
      if (props.open && !previous.open) return Message.Opened();
      return isMoved(props.subject, previous.subject) ? Message.ChangedSubject() : undefined;
    },
    update: ($, message) => {
      const { model, props } = $;
      return Message.match(message, {
        Opened: () =>
          $.set(
            model.making ? { ...model, making: false } : seed(props.subject, model.generation + 1),
          ),
        ToggledAdvanced: ({ open }) => $.set({ ...model, unfolded: open }),
        ClickedMake: () =>
          $.set({ ...model, making: true }).emit(
            UnitDialogEvents.Closed({ saved: false, toMake: true }),
          ),
        ChangedSubject: () =>
          model.problem !== null && isStale(model.problem)
            ? $.set({ ...model, ...rebasedOnto(model.draft, model.base, props.subject) })
            : $.set(model),
        Edited: ({ draft }) => $.set(model.submitted ? model : { ...model, draft }),
        ClickedSave: ({ step }) => {
          const base = currentOf(model.base, props.subject);
          return model.submitted || !isReady(model.draft, base)
            ? $.set(model)
            : $.set({ ...model, ...sending(base, step), besides: false }).run(
                save(model.draft, base, step, model.generation),
              );
        },
        ClickedAside: () => {
          const base = currentOf(model.base, props.subject);
          return model.submitted || options.aside === undefined || options.aside.blocked(base)
            ? $.set(model)
            : $.set({ ...model, ...sending(base, "save"), besides: true }).run(
                save(options.aside.draft, base, "save", model.generation),
              );
        },
        ClickedClose: () => $.set(model).emit(UnitDialogEvents.Closed({ saved: false })),
        SucceededSave: ({ generation, done }) =>
          generation === model.generation
            ? $.set({ ...model, saving: null })
                .send(ToastProvider, notice("success", done))
                .emit(UnitDialogEvents.Closed({ saved: true }))
            : $.set(model).send(ToastProvider, notice("success", done)),
        FailedSave: ({ generation, problem }) => {
          if (generation !== model.generation)
            return $.set(model).send(
              ToastProvider,
              failureNotice(`Could not save ${options.nameOf(props.subject)}`, problemOf(problem)),
            );
          if (isSaved(problem))
            return $.set({ ...model, saving: null })
              .send(ToastProvider, failureNotice(problem.title, problemOf(problem)))
              .emit(UnitDialogEvents.Closed({ saved: true }));
          const moved = isStale(problem) && isMoved(props.subject, model.base);
          return $.set({
            ...model,
            saving: null,
            submitted: false,
            problem,
            ...(moved ? rebasedOnto(model.draft, model.base, props.subject) : {}),
          });
        },
      });
    },
    subscriptions: ({ model }) => expecting([model.saving], () => model.saving !== null),
    view: (h, model) => {
      const { draft, saving, submitted } = model;
      const base = submitted ? model.base : currentOf(model.base, h.props.subject);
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
        problem: model.problem,
        notice: model.rebased,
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
  return { definition: definition.pipe(Component.provide(Receipts.layer)), Message };
};
