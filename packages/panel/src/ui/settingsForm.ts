import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { Command, Component, Mount, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { expecting, withReceipts } from "../api/Receipts.ts";
import { returnFocusToForm } from "../browser/focusReturn.ts";
import { Announce } from "./Announcer.ts";
import { Button, PlainButton } from "./Button.ts";
import { InlineCallout, ProblemBanner } from "./Callout.ts";
import {
  type FieldWords,
  formDraft,
  type FormNotice,
  type Held,
  heldOf,
  openProblem,
} from "./formDraft.ts";
import { Glide } from "./Glide.ts";
import { notice } from "./notices.ts";
import { CodedProblem, codedProblemOf, type Problem } from "./problem.ts";
import { FormOrder, holdUnsaved, SaveUnsaved, SettleUnsaved } from "./UnsavedForms.ts";

export const thenRefetched = Command.afterRefetch("5 seconds");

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
    /** Set when someone else changed the settings below an edit that cannot be merged. */
    readonly restart?: M | null;
    /** The edits were merged with a change that someone else saved. */
    readonly notice?: FormNotice | null;
    readonly problem: Problem | null;
    readonly onSubmit: M;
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
          options.restart !== undefined && options.restart !== null && !options.frozen
            ? InlineCallout(h, {
                tone: "warning",
                text: "This changed while you were editing. Reload to discard your edits and start again.",
                actions: [
                  Button(h, {
                    size: "sm",
                    variant: "ghost",
                    onPress: options.restart,
                    children: ["Reload"],
                  }),
                ],
              })
            : null,
          options.notice === undefined || options.notice === null || options.frozen
            ? null
            : h.div
                .key("merged")
                .onMount(Reveal())
                .children(
                  InlineCallout(h, {
                    tone: "warning",
                    text: `${options.notice.title}. ${options.notice.detail}`,
                  }),
                ),
          options.problem === null
            ? null
            : h.div
                .key("problem")
                .onMount(Reveal())
                .children(ProblemBanner(h, { error: options.problem })),
        ),
      PlainButton(h).attrs({ type: "submit", hidden: "" }),
    );

export const settingsForm = <Saved, Draft extends object, R, RowsR>(options: {
  readonly name: string;
  /** What the pill calls these settings: the group's title. */
  readonly what: string;
  readonly done: string;
  readonly saved: Schema.Codec<Saved, unknown>;
  readonly draft: Schema.Codec<Draft, unknown>;
  readonly seed: (saved: Saved) => Draft;
  readonly words: FieldWords<Draft>;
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
    SawSaved: {},
    Submitted: {},
    Ordered: { order: FormOrder },
    SucceededSave: {},
    FailedSave: { problem: CodedProblem },
  });
  const form = formDraft({ nameOf: () => options.what, seed: options.seed, words: options.words });
  const current = (live: Saved, typed: Held<Saved, Draft> | null) => {
    const held = typed === null ? form.start(live) : form.current(typed, live, false);
    const { base, draft } = held;
    return {
      ...held,
      blocked: options.blockedBy?.(draft, base) ?? null,
      dirty: !Equal.equals(draft, options.seed(base)) && (options.changes?.(draft, base) ?? true),
    };
  };
  /**
   * Whether someone else saved the same edit, which must not come back with their next change. One
   * that is not worth a save yet, such as "2." on the way to "2.5", goes on.
   */
  const isOver = (live: Saved, held: Held<Saved, Draft>) => {
    const { base, draft, dirty } = current(live, held);
    return Equal.equals(draft, options.seed(base)) || (!dirty && current(held.base, held).dirty);
  };
  const Form = Html.component({
    name: options.name,
    props: Schema.Struct({ saved: options.saved, locked: Schema.Boolean }),
    model: Schema.Struct({
      held: Schema.NullOr(heldOf(options.saved, options.draft)),
      frozen: Schema.Boolean,
      problem: Schema.NullOr(CodedProblem),
    }),
    message: Message,
  }).make({
    init: () => ({ held: null, frozen: false, problem: null }),
    onPropsChange: ({ saved }, previous) =>
      Equal.equals(saved, previous.saved) ? undefined : Message.SawSaved(),
    update: {
      SawSaved: ($) => {
        const { held, frozen } = $.model;
        return held !== null && !frozen && isOver($.props.saved, held)
          ? $.evolve({ held: null, problem: null })
          : $.model;
      },
      Edited: ($, { draft }) => {
        if ($.model.frozen) return $.model;
        const { base, notice: said } = current($.props.saved, $.model.held);
        return $.evolve({ held: { base, draft, notice: said }, problem: null });
      },
      Submitted: ($) => {
        const { dirty, blocked } = current($.props.saved, $.model.held);
        if (blocked !== null) return $.run(Announce.make({ text: blocked }).pipe(Command.asNoop));
        return dirty && !$.props.locked
          ? $.run(SaveUnsaved.make({ names: [options.what] }).pipe(Command.asNoop))
          : $.model;
      },
      Ordered: ($, { order }) => {
        if (order === "discard") return $.set({ held: null, frozen: false, problem: null });
        if (order === "freeze") return $.evolve({ frozen: true });
        if (order === "release") return $.evolve({ frozen: false });
        const { base, draft, dirty, blocked } = current($.props.saved, $.model.held);
        if ($.props.locked || !dirty || blocked !== null)
          return $.evolve({ held: (held) => (dirty ? held : null), frozen: false }).run(
            SettleUnsaved.make({ name: options.what, saved: !dirty }).pipe(Command.asNoop),
          );
        return $.evolve({ held: { base, draft, notice: null }, frozen: true, problem: null }).run(
          options.save(base, draft).pipe(
            Command.match({
              onSuccess: () => Message.SucceededSave(),
              onFailure: (error) => Message.FailedSave({ problem: codedProblemOf(error) }),
            }),
          ),
        );
      },
      SucceededSave: ($) =>
        $.set({ held: null, frozen: false, problem: null })
          .send(ToastProvider, notice("success", options.done))
          .run(SettleUnsaved.make({ name: options.what }).pipe(Command.asNoop)),
      FailedSave: ($, { problem }) =>
        $.evolve(
          $.model.held !== null && isOver($.props.saved, $.model.held)
            ? { held: null, frozen: false, problem: null }
            : { frozen: false, problem },
        ).run(SettleUnsaved.make({ name: options.what, saved: false }).pipe(Command.asNoop)),
    },
    subscriptions: ({ model, props }) => {
      const { dirty, blocked } = current(props.saved, model.held);
      const unsaved = holdUnsaved({
        name: options.what,
        // Its turn to save comes only while it is held, also once someone else saved the same.
        dirty: dirty || model.frozen,
        blocked: blocked !== null,
        onOrder: (order) => Message.Ordered({ order }),
      });
      return [...expecting([model.frozen], () => model.frozen), ...unsaved];
    },
    view: (h, model) => {
      const { base, draft, notice: said } = current(h.props.saved, model.held);
      return UnsavedForm(h, {
        name: options.what,
        frozen: model.frozen,
        notice: said,
        problem: openProblem(model.problem, said !== null),
        onSubmit: Message.Submitted(),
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
  return Form.pipe(withReceipts);
};
