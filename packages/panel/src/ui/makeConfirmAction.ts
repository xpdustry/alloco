import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { expecting, withReceipts } from "../api/Receipts.ts";
import { ConfirmDialog, type ConfirmDialogProps } from "./ConfirmDialog.ts";
import { notice } from "./notices.ts";
import { CodedProblem, codedProblemOf } from "./problem.ts";

export const ConfirmActionEvents = UiSchema.TaggedEnum({
  Closed: { confirmed: Schema.Boolean },
});

export const makeConfirmAction = <Target, Success, Failure, Requirements>(options: {
  readonly name: string;
  readonly target: Schema.Codec<Target, unknown>;
  readonly describe: (
    target: Target,
    state: { readonly problem: CodedProblem | null },
  ) => Omit<ConfirmDialogProps, "open" | "pending" | "problem">;
  readonly run: (target: Target) => Command.Unmatched<Success, Failure, Requirements, "Effect">;
  readonly done?: string | ((target: Target) => string | null);
}) => {
  const Message = UiSchema.TaggedEnum({
    Opened: { target: options.target },
    Confirmed: {},
    Succeeded: { done: Schema.NullOr(Schema.String) },
    Failed: { problem: CodedProblem },
    ClickedClose: {},
  });

  const definition = Html.component({
    name: options.name,
    props: Schema.Struct({ target: Schema.NullOr(options.target) }),
    model: Schema.Struct({
      held: Schema.NullOr(options.target),
      pending: Schema.Boolean,
      problem: Schema.NullOr(CodedProblem),
    }),
    message: Message,
    events: ConfirmActionEvents,
  }).make({
    init: ({ props }) => ({ held: props.target, pending: false, problem: null }),
    onPropsChange: (props, previous) =>
      props.target !== null && previous.target === null
        ? Message.Opened({ target: props.target })
        : undefined,
    update: ($, message) => {
      const { model, props } = $;
      return Message.match(message, {
        Opened: ({ target }) => $.set({ held: target, pending: false, problem: null }),
        Confirmed: () => {
          const active = props.target;
          if (model.pending || active === null) return $.set(model);
          return $.set({ ...model, held: active, pending: true, problem: null }).run(
            Command.match(options.run(active), {
              onSuccess: () =>
                Message.Succeeded({
                  done:
                    options.done === undefined
                      ? null
                      : typeof options.done === "string"
                        ? options.done
                        : options.done(active),
                }),
              onFailure: (error) => Message.Failed({ problem: codedProblemOf(error) }),
            }),
          );
        },
        Succeeded: ({ done }) => {
          const next = $.set({ ...model, pending: false });
          return (
            done === null || done === "" ? next : next.send(ToastProvider, notice("success", done))
          ).emit(ConfirmActionEvents.Closed({ confirmed: true }));
        },
        Failed: ({ problem }) => $.set({ ...model, pending: false, problem }),
        ClickedClose: () =>
          model.pending
            ? $.set(model)
            : $.set(model).emit(ConfirmActionEvents.Closed({ confirmed: false })),
      });
    },
    subscriptions: ({ model }) => expecting([model.pending], () => model.pending),
    view: (h, { held, pending, problem }) => {
      const active = h.props.target ?? held;
      const details =
        active === null
          ? { title: "", confirmLabel: "Confirm" }
          : options.describe(active, { problem });
      return ConfirmDialog(h, {
        key: options.name,
        props: {
          ...details,
          open: h.props.target !== null,
          pending,
          problem,
        },
        onEmit: {
          Confirmed: () => Message.Confirmed(),
          Closed: () => Message.ClickedClose(),
        },
      });
    },
  });
  return { definition: definition.pipe(withReceipts), Message };
};
