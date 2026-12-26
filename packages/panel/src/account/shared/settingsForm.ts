import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { Command, Component, Mount, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { expecting, Receipts } from "../../api/Receipts.ts";
import { returnFocusToForm } from "../../browser/focusReturn.ts";
import { Announce } from "../../ui/Announcer.ts";
import { Button, PlainButton } from "../../ui/Button.ts";
import { InlineCallout, ProblemBanner } from "../../ui/Callout.ts";
import { Glide } from "../../ui/Glide.ts";
import { notice } from "../../ui/notices.ts";
import { Problem, problemOf } from "../../ui/problem.ts";
import { FormOrder, holdUnsaved, SaveUnsaved, SettleUnsaved } from "../../ui/UnsavedForms.ts";

export const thenRefetched = Command.afterRefetch("5 seconds");

export interface Held<Saved, Draft> {
  readonly base: Saved;
  readonly draft: Draft;
}

export const editOf = <Saved, Draft>(
  live: Saved,
  seed: (saved: Saved) => Draft,
  held: Held<Saved, Draft> | null,
) => {
  if (held === null) return { base: live, draft: seed(live), dirty: false, moved: false };
  const base = Equal.equals(seed(live), seed(held.base)) ? live : held.base;
  const dirty = !Equal.equals(held.draft, seed(base));
  return { base, draft: held.draft, dirty, moved: !Equal.equals(base, live) };
};

const ReturnFocus = Mount.make("ReturnFocus", {}, (form: HTMLElement) =>
  Effect.as(
    Effect.acquireRelease(
      Effect.sync(() => returnFocusToForm(form)),
      (stop) => Effect.sync(stop),
    ),
    Component.noop,
  ),
);

const Reveal = Mount.make("RevealProblem", {}, (problem: HTMLElement) =>
  Effect.sync(() => {
    problem.scrollIntoView({ block: "nearest" });
    return Component.noop;
  }),
);

/**
 * The rows of a settings page that save together. It has no button of its own: the shell's pill
 * saves and discards it, and so does Enter in a field.
 */
export const UnsavedForm = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly name: string;
    readonly frozen: boolean;
    /** Someone else changed these settings since the edit began. */
    readonly moved: boolean;
    readonly problem: Problem | null;
    readonly onSubmit: M;
    readonly onRestart: M;
    readonly children: C;
  },
) =>
  h.form
    .class("outline-none")
    .attrs({
      "aria-label": options.name,
      "data-unsaved-form": "",
      tabindex: "-1",
      inert: options.frozen ? "" : undefined,
    })
    .onMount(ReturnFocus())
    .on("submit", options.onSubmit, { preventDefault: true })
    .children(
      Glide(h, { children: options.children }),
      h.div
        .key("notice")
        .class("flex flex-col gap-3 px-4 py-3.5 outline-none empty:hidden border-t")
        .attrs({ "data-slot": "field-row", "data-form-notice": "", tabindex: "-1" })
        .children(
          options.moved && !options.frozen
            ? InlineCallout(h, {
                tone: "warning",
                text: "This changed while you were editing. Reload to discard your edits and start again.",
                actions: [
                  Button(h, {
                    size: "sm",
                    variant: "ghost",
                    onPress: options.onRestart,
                    children: ["Reload"],
                  }),
                ],
              })
            : null,
          options.problem === null
            ? null
            : h.div
                .key("problem")
                .onMount(Reveal())
                .children(ProblemBanner(h, { error: options.problem })),
        ),
      PlainButton(h).attrs({ type: "submit", hidden: "" }),
    );

export const settingsForm = <Saved, Draft, R, RowsR>(options: {
  readonly name: string;
  /** What the pill calls these settings: the group's title. */
  readonly what: string;
  readonly done: string;
  readonly saved: Schema.Codec<Saved, unknown>;
  readonly draft: Schema.Codec<Draft, unknown>;
  readonly seed: (saved: Saved) => Draft;
  readonly blockedBy?: (draft: Draft, base: Saved) => string | null;
  readonly changes?: (draft: Draft, base: Saved) => boolean;
  readonly save: (base: Saved, draft: Draft) => Command.Unmatched<unknown, unknown, R, "Effect">;
  readonly rows: <M>(
    h: Html.H<M>,
    form: {
      readonly draft: Draft;
      readonly base: Saved;
      readonly live: Saved;
      readonly disabled: boolean;
      readonly edit: (patch: Partial<Draft>) => M;
    },
  ) => View.Children<M, RowsR>;
}) => {
  const Message = UiSchema.TaggedEnum({
    Edited: { draft: options.draft },
    Submitted: {},
    Ordered: { order: FormOrder },
    SucceededSave: {},
    FailedSave: { problem: Problem },
  });
  const current = (live: Saved, held: Held<Saved, Draft> | null) => {
    const edit = editOf(live, options.seed, held);
    const { draft, base } = edit;
    return {
      ...edit,
      blocked: options.blockedBy?.(draft, base) ?? null,
      dirty: edit.dirty && (options.changes?.(draft, base) ?? true),
    };
  };
  const Form = Html.component({
    name: options.name,
    props: Schema.Struct({ saved: options.saved, locked: Schema.Boolean }),
    model: Schema.Struct({
      held: Schema.NullOr(Schema.Struct({ base: options.saved, draft: options.draft })),
      frozen: Schema.Boolean,
      problem: Schema.NullOr(Problem),
    }),
    message: Message,
  }).make({
    init: () => ({ held: null, frozen: false, problem: null }),
    update: {
      Edited: ($, { draft }) =>
        $.model.frozen
          ? $.model
          : $.evolve({
              held: { base: editOf($.props.saved, options.seed, $.model.held).base, draft },
              problem: null,
            }),
      Submitted: ($) => {
        const { dirty, moved, blocked } = current($.props.saved, $.model.held);
        if (blocked !== null) return $.run(Announce.make({ text: blocked }).pipe(Command.asNoop));
        return dirty && !moved && !$.props.locked
          ? $.run(SaveUnsaved.make({ names: [options.what] }).pipe(Command.asNoop))
          : $.model;
      },
      Ordered: ($, { order }) => {
        if (order === "discard") return $.set({ held: null, frozen: false, problem: null });
        if (order === "freeze") return $.evolve({ frozen: true });
        const { base, draft, dirty, moved, blocked } = current($.props.saved, $.model.held);
        if ($.props.locked || !dirty || moved || blocked !== null)
          return $.evolve({ frozen: false }).run(
            SettleUnsaved.make({ name: options.what }).pipe(Command.asNoop),
          );
        return $.evolve({ frozen: true, problem: null }).run(
          options.save(base, draft).pipe(
            Command.match({
              onSuccess: () => Message.SucceededSave(),
              onFailure: (error) => Message.FailedSave({ problem: problemOf(error) }),
            }),
          ),
        );
      },
      SucceededSave: ($) =>
        $.set({ held: null, frozen: false, problem: null })
          .send(ToastProvider, notice("success", options.done))
          .run(SettleUnsaved.make({ name: options.what }).pipe(Command.asNoop)),
      FailedSave: ($, { problem }) =>
        $.evolve({ frozen: false, problem }).run(
          SettleUnsaved.make({ name: options.what }).pipe(Command.asNoop),
        ),
    },
    subscriptions: ({ model, props }) => {
      const { dirty, moved, blocked } = current(props.saved, model.held);
      const unsaved = holdUnsaved({
        name: options.what,
        dirty,
        blocked: blocked !== null || moved,
        onOrder: (order) => Message.Ordered({ order }),
      });
      return [...expecting([model.frozen], () => model.frozen), ...unsaved];
    },
    view: (h, model) => {
      const { base, draft, moved } = current(h.props.saved, model.held);
      return UnsavedForm(h, {
        name: options.what,
        frozen: model.frozen,
        moved,
        problem: model.problem,
        onSubmit: Message.Submitted(),
        onRestart: Message.Ordered({ order: "discard" }),
        children: options.rows(h, {
          draft,
          base,
          live: h.props.saved,
          disabled: h.props.locked,
          edit: (patch) => Message.Edited({ draft: { ...draft, ...patch } }),
        }),
      });
    },
  });
  return Form.pipe(Component.provide(Receipts.layer));
};
