import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { Command, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { ALLOWED, deniedBecause, Gate } from "../api/accessGates.ts";
import { expecting, withReceipts } from "../api/Receipts.ts";
import { Button, PlainButton } from "./Button.ts";
import { Callout, ProblemBanner } from "./Callout.ts";
import { Dialog, DialogCancel, type DialogParts } from "./Dialog.ts";
import {
  type FieldWords,
  formDraft,
  type FormNotice,
  type Held,
  heldOf,
  openProblem,
} from "./formDraft.ts";
import { GatedButton } from "./GatedButton.ts";
import { Icon } from "./Icons.ts";
import { failureNotice, notice } from "./notices.ts";
import { CodedProblem, codedProblemOf, type Problem, problemOf } from "./problem.ts";

const FormSaveStep = Schema.Literals(["save", "restart"]);
type FormSaveStep = typeof FormSaveStep.Type;

export const FormDialogEvents = UiSchema.TaggedEnum({
  Closed: {
    saved: Schema.Boolean,
    /** Left to make something to pick here. What was typed is still there on the way back. */
    toMake: Schema.optionalKey(Schema.Boolean),
  },
});

export const FormDialog = <
  M,
  const B extends View.Children<M>,
  const A extends View.Children<M> = [],
  const S extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly open: boolean;
    readonly title: string;
    readonly description?: string;
    readonly submitLabel: string;
    readonly saving: boolean;
    readonly submitting?: boolean;
    readonly ready: boolean;
    readonly gate?: Gate;
    readonly blocked?: string | null;
    readonly problem: Problem | null;
    readonly notice?: FormNotice | null;
    readonly onSubmit: M;
    readonly onClose: M;
    readonly body: (dialog: DialogParts) => B;
    readonly aside?: S;
    readonly actions?: A;
  },
) => {
  const { key, open, saving, gate, blocked = null, notice: said = null } = options;
  const form = h.id(`${key}-form`);
  const gated = gate !== undefined || blocked !== null;
  const effectiveGate = gate ?? ALLOWED;
  return h.div.class("contents").children(
    Dialog(h, {
      key,
      open,
      title: options.title,
      ...(options.description === undefined ? {} : { description: options.description }),
      dismissible: !saving,
      closeLabel: "Cancel",
      onClose: options.onClose,
      body: (dialog) => [
        h.form
          .id(form)
          .class("grid gap-4")
          .on("submit", options.onSubmit, { preventDefault: true })
          .children(
            said === null
              ? null
              : Callout(h, {
                  tone: "warning",
                  title: said.title,
                  children: [h.p(said.detail)],
                }),
            h.div.class("contents").children(options.body(dialog)),
            options.problem === null ? null : ProblemBanner(h, { error: options.problem }),
            gated ? PlainButton(h).attrs({ type: "submit", hidden: "", tabindex: "-1" }) : null,
          ),
      ],
      footer: (dialog) => [
        h.span.class("contents").children(options.aside ?? []),
        DialogCancel(h, dialog, { disabled: saving }),
        options.actions === undefined ? null : h.span.class("contents").children(options.actions),
        gated
          ? GatedButton(h, {
              key: `${key}-submit`,
              props: {
                label: options.submitLabel,
                variant: "default",
                gate:
                  effectiveGate.allowed && blocked !== null
                    ? deniedBecause(blocked)
                    : effectiveGate,
                loading: options.submitting ?? saving,
                disabled: !options.ready,
              },
              onEmit: { Pressed: () => options.onSubmit },
            })
          : Button(h, {
              variant: "default",
              type: "submit",
              form,
              loading: options.submitting ?? saving,
              disabled: !options.ready || saving,
              children: [options.submitLabel],
            }),
      ],
    }),
  );
};

export interface FormDialogContext<M, Subject, Draft> {
  readonly subject: Subject;
  readonly draft: Draft;
  readonly disabled: boolean;
  readonly saving: boolean;
  readonly dialog: DialogParts;
  readonly unfolded: boolean;
  readonly edit: (draft: Draft) => M;
  readonly patch: (change: Partial<Draft>) => M;
  readonly toggleAdvanced: (open: boolean) => M;
  readonly onMake: M;
}

const isRestartFailure = ({ code }: CodedProblem) => code === "restart_failed";

export const makeFormDialog = <
  Subject extends object,
  Draft extends object,
  Success,
  Failure,
  Requirements,
  BodyR = never,
>(options: {
  readonly name: string;
  readonly subject: Schema.Codec<Subject, unknown>;
  readonly draft: Schema.Codec<Draft, unknown>;
  readonly title: string | ((subject: Subject) => string);
  readonly description?: string | ((subject: Subject) => string);
  readonly submitLabel: string | ((draft: Draft, subject: Subject) => string);
  readonly seed: (subject: Subject) => Draft;
  /** Enables live-rebase via `formDraft` when the underlying subject changes while open. */
  readonly words?: FieldWords<Draft>;
  readonly nameOf?: (subject: Subject) => string;
  /** What to say of a change by someone else that the fields do not show. */
  readonly moved?: (latest: Subject, base: Subject) => FormNotice | null;
  /** What the open dialog follows, if some of the subject must stay as it was when it opened. */
  readonly freshen?: (base: Subject, latest: Subject) => Subject;
  /** Whether the advanced settings start in view. */
  readonly unfolded?: (draft: Draft) => boolean;
  readonly startsReady?: (subject: Subject) => boolean;
  /** Returns a blocking reason when the form cannot be submitted yet. */
  readonly blockedBy?: (draft: Draft, subject: Subject) => string | null;
  /** Show the blocking reason as a tooltip on the disabled submit button. */
  readonly showBlocked?: boolean;
  readonly aside?: {
    readonly label: string;
    readonly draft: Draft;
    readonly shown: (subject: Subject) => boolean;
    readonly blocked: (subject: Subject) => boolean;
  };
  readonly submit: (
    draft: Draft,
    subject: Subject,
    step: FormSaveStep,
  ) => Command.Unmatched<Success, Failure, Requirements, "Effect">;
  readonly done: (draft: Draft, subject: Subject, step: FormSaveStep, result: Success) => string;
  readonly body: <M>(
    h: Html.H<M>,
    ctx: FormDialogContext<M, Subject, Draft>,
  ) => View.Children<M, BodyR>;
}) => {
  const Message = UiSchema.TaggedEnum({
    Opened: {},
    Edited: { draft: options.draft },
    ClickedSave: { step: FormSaveStep },
    ClickedAside: {},
    ClickedClose: {},
    ClickedMake: {},
    ToggledAdvanced: { open: Schema.Boolean },
    SucceededSave: { done: Schema.String },
    FailedSave: { problem: CodedProblem },
  });

  const form =
    options.words === undefined
      ? null
      : formDraft<Subject, Draft>({
          nameOf: options.nameOf ?? (() => "This item"),
          seed: options.seed,
          words: options.words,
          moved: options.moved,
        });

  const startHeld = (subject: Subject): Held<Subject, Draft> =>
    form !== null
      ? form.start(subject)
      : { base: subject, draft: options.seed(subject), notice: null };

  const seedModel = (subject: Subject | null) => {
    const held = subject === null ? null : startHeld(subject);
    return {
      held,
      saving: null,
      besides: false,
      problem: null,
      submitted: false,
      unfolded: held === null ? false : (options.unfolded?.(held.draft) ?? false),
      making: false,
    };
  };

  const currentOf = (
    held: Held<Subject, Draft>,
    submitted: boolean,
    latest: Subject,
  ): Held<Subject, Draft> => {
    if (form === null) {
      return submitted ? held : { ...held, base: options.freshen?.(held.base, latest) ?? latest };
    }
    return form.current(held, options.freshen?.(held.base, latest) ?? latest, submitted);
  };

  const isDirty = (draft: Draft, base: Subject) => !Equal.equals(draft, options.seed(base));
  const blockedOf = (draft: Draft, base: Subject) => options.blockedBy?.(draft, base) ?? null;
  const isReady = (draft: Draft, base: Subject) =>
    (isDirty(draft, base) || options.startsReady?.(base) === true) &&
    blockedOf(draft, base) === null;

  const sending = (held: Held<Subject, Draft>, step: FormSaveStep) => ({
    held: { ...held, notice: null },
    saving: step,
    problem: null,
    submitted: true,
  });

  const activeOf = (
    held: Held<Subject, Draft> | null,
    submitted: boolean,
    subject: Subject | null,
  ): Held<Subject, Draft> | null => {
    if (held === null) return subject === null ? null : startHeld(subject);
    return subject === null ? held : currentOf(held, submitted, subject);
  };

  const labelsOf = (draft: Draft, base: Subject) => ({
    title: typeof options.title === "string" ? options.title : options.title(base),
    description:
      options.description === undefined
        ? undefined
        : typeof options.description === "string"
          ? options.description
          : options.description(base),
    submitLabel:
      typeof options.submitLabel === "string"
        ? options.submitLabel
        : options.submitLabel(draft, base),
  });

  const save = (draft: Draft, base: Subject, step: FormSaveStep) =>
    options.submit(draft, base, step).pipe(
      Command.match({
        onSuccess: (result) =>
          Message.SucceededSave({ done: options.done(draft, base, step, result) }),
        onFailure: (error) => Message.FailedSave({ problem: codedProblemOf(error) }),
      }),
    );

  const definition = Html.component({
    name: options.name,
    props: Schema.Struct({
      open: Schema.Boolean,
      subject: Schema.NullOr(options.subject),
      mayRestart: Schema.optionalKey(Schema.Boolean),
      gate: Schema.optionalKey(Gate),
    }),
    model: Schema.Struct({
      held: Schema.NullOr(heldOf(options.subject, options.draft)),
      saving: Schema.NullOr(FormSaveStep),
      besides: Schema.Boolean,
      problem: Schema.NullOr(CodedProblem),
      submitted: Schema.Boolean,
      unfolded: Schema.Boolean,
      making: Schema.Boolean,
    }),
    message: Message,
    events: FormDialogEvents,
  }).make({
    init: ($) => seedModel($.props.subject),
    onPropsChange: (props, previous) =>
      props.open && !previous.open ? Message.Opened() : undefined,
    update: ($, message) => {
      const { model, props } = $;
      return Message.match(message, {
        Opened: () => {
          if (model.saving !== null) return $.set(model);
          return $.set(
            model.making && model.held !== null
              ? { ...model, making: false }
              : seedModel(props.subject),
          );
        },
        ToggledAdvanced: ({ open }) => $.set({ ...model, unfolded: open }),
        ClickedMake: () =>
          $.set({ ...model, making: true }).emit(
            FormDialogEvents.Closed({ saved: false, toMake: true }),
          ),
        Edited: ({ draft }) => {
          if (model.submitted || props.subject === null || model.held === null) return $.set(model);
          return $.set({
            ...model,
            held: { ...currentOf(model.held, model.submitted, props.subject), draft },
            problem: null,
          });
        },
        ClickedSave: ({ step }) => {
          if (!props.open || props.subject === null || model.held === null || model.submitted)
            return $.set(model);
          const held = currentOf(model.held, model.submitted, props.subject);
          if (!isReady(held.draft, held.base)) return $.set(model);
          if (props.gate !== undefined && !props.gate.allowed) return $.set(model);
          return $.set({ ...model, ...sending(held, step), besides: false }).run(
            save(held.draft, held.base, step),
          );
        },
        ClickedAside: () => {
          if (
            !props.open ||
            props.subject === null ||
            model.held === null ||
            model.submitted ||
            options.aside === undefined
          )
            return $.set(model);
          const held = currentOf(model.held, model.submitted, props.subject);
          return options.aside.blocked(held.base)
            ? $.set(model)
            : $.set({ ...model, ...sending(held, "save"), besides: true }).run(
                save(options.aside.draft, held.base, "save"),
              );
        },
        ClickedClose: () =>
          model.saving !== null
            ? $.set(model)
            : $.set(model).emit(FormDialogEvents.Closed({ saved: false })),
        SucceededSave: ({ done }) => {
          const next = $.set({ ...model, saving: null });
          return (done === "" ? next : next.send(ToastProvider, notice("success", done))).emit(
            FormDialogEvents.Closed({ saved: true }),
          );
        },
        FailedSave: ({ problem }) =>
          isRestartFailure(problem)
            ? $.set({ ...model, saving: null })
                .send(ToastProvider, failureNotice(problem.title, problemOf(problem)))
                .emit(FormDialogEvents.Closed({ saved: true }))
            : $.set({ ...model, saving: null, submitted: false, problem }),
      });
    },
    subscriptions: ({ model }) => expecting([model.saving], () => model.saving !== null),
    view: (h, model) => {
      const active = activeOf(model.held, model.submitted, h.props.subject);
      if (active === null) return h.div.class("contents");
      const { saving, submitted, problem } = model;
      const { base, draft, notice: said } = active;
      const settled = submitted && saving === null;
      const blocked = blockedOf(draft, base);
      const ready = !settled && isReady(draft, base);
      const { title, description, submitLabel } = labelsOf(draft, base);
      return FormDialog(h, {
        key: options.name,
        open: h.props.open && h.props.subject !== null,
        title,
        ...(description === undefined ? {} : { description }),
        saving: saving !== null,
        submitting: saving === "save" && !model.besides,
        ready: ready && saving !== "restart",
        ...(h.props.gate === undefined ? {} : { gate: h.props.gate }),
        ...(options.showBlocked === true ? { blocked } : {}),
        submitLabel,
        problem: openProblem(problem, said !== null),
        notice: said,
        onSubmit: Message.ClickedSave({ step: "save" }),
        onClose: Message.ClickedClose(),
        body: (dialog) =>
          options.body(h, {
            subject: base,
            draft,
            disabled: submitted,
            saving: saving !== null,
            dialog,
            unfolded: model.unfolded,
            edit: (next) => Message.Edited({ draft: next }),
            patch: (change) => Message.Edited({ draft: { ...draft, ...change } }),
            toggleAdvanced: (open) => Message.ToggledAdvanced({ open }),
            onMake: Message.ClickedMake(),
          }),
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
        actions:
          h.props.mayRestart === true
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
