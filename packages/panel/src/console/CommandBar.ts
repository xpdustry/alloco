import { Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { Input, ToastProvider } from "effect/ui/kit";

import { SendConsoleCommand } from "../api/serverCommands.ts";
import { Button, buttonLook, PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.ts";
import { failureNotice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { INPUT } from "../ui/TextField.ts";
import { KeepComposer, ReadComposer, recallStep, withSent } from "./composer.ts";

const Step = Schema.Literals([-1, 1]);

const CommandBarMessage = UiSchema.TaggedEnum({
  ReadKept: { draft: Schema.String, sent: Schema.Array(Schema.String) },
  UpdatedDraft: { draft: Schema.String },
  PressedRecall: { step: Step },
  ClickedChip: { insert: Schema.String },
  Submitted: {},
  SucceededSend: {},
  FailedSend: { command: Schema.String, problem: Problem },
  ChangedFocus: { focused: Schema.Boolean },
  Focused: {},
});
type CommandBarMessage = typeof CommandBarMessage.Type;
type H = Html.H<CommandBarMessage>;

const CommandBarEvents = UiSchema.TaggedEnum({ Sent: {} });

const Field = Html.ref("ConsoleCommand", "input");
const focusField = HtmlCommand.focus(Field, () => CommandBarMessage.Focused());

const CommandBarProps = Schema.Struct({
  unitId: Ids.UnitId,
  running: Schema.Boolean,
  connected: Schema.Boolean,
  /** Whether the reader may send commands is not known yet. */
  checking: Schema.Boolean,
  /** Why the reader may not send commands, or null when they may. */
  refusal: Schema.NullOr(Schema.String),
  phone: Schema.Boolean,
  chips: Schema.Array(Schema.Struct({ label: Schema.String, insert: Schema.String })),
});

/** Why nobody can type, on a line of its own: it stays until someone acts. */
const blockOf = ({ refusal, running }: typeof CommandBarProps.Type) =>
  refusal ?? (running ? null : "Start the server to send commands.");

const isReady = (props: typeof CommandBarProps.Type) =>
  blockOf(props) === null && !props.checking && props.connected;

/** Says what passes by itself in the field, where it moves nothing. */
const placeholderOf = ({ checking, refusal, running, connected }: typeof CommandBarProps.Type) => {
  if (checking) return "Checking permissions…";
  if (refusal !== null) return "Read-only console";
  if (!running) return "Server is stopped";
  return connected ? "Type a command" : "Console is not connected";
};

/** Keeps the phone's keyboard up while a button is pressed. */
const keepsFocus = [() => undefined, { preventDefault: "always" }] as const;

const Shortcuts = (
  h: H,
  options: {
    readonly chips: typeof CommandBarProps.Type.chips;
    readonly hasPrevious: boolean;
    readonly hasNext: boolean;
  },
) => {
  const recall = (step: -1 | 1, label: string, disabled: boolean) =>
    PlainButton(h)
      .class(buttonLook({ variant: "ghost", size: "icon", className: "size-9 text-foreground" }))
      .key(label)
      .attr("aria-label", label)
      .disabled(disabled)
      .on("pointerdown", ...keepsFocus)
      .on("click", CommandBarMessage.PressedRecall({ step }))
      .children(Icon(h, step < 0 ? "arrowUp" : "arrowDown"));
  return h.div
    .key("shortcuts")
    .class("console-shortcuts flex items-center gap-1.5 border-t border-border bg-card px-2.5 py-1")
    .attrs({ role: "toolbar", "aria-label": "Command shortcuts" })
    .children(
      recall(-1, "Previous command", !options.hasPrevious),
      recall(1, "Next command", !options.hasNext),
      options.chips.length === 0
        ? null
        : h.div.class("flex min-w-0 flex-1 items-center gap-1.5").children(
            options.chips.map(({ label, insert }) =>
              PlainButton(h)
                .class(
                  buttonLook({
                    className:
                      "min-w-0 flex-1 rounded-md border-transparent bg-secondary px-2 font-mono text-xs",
                  }),
                )
                .key(label)
                .on("pointerdown", ...keepsFocus)
                .on("click", CommandBarMessage.ClickedChip({ insert }))
                .children(label),
            ),
          ),
    );
};

export const CommandBar = Html.component({
  name: "CommandBar",
  props: CommandBarProps,
  model: Schema.Struct({
    draft: Schema.String,
    sent: Schema.Array(Schema.String),
    recall: Schema.NullOr(Schema.Finite),
    /** What was typed before browsing the sent commands. */
    stashed: Schema.String,
    focused: Schema.Boolean,
  }),
  message: CommandBarMessage,
  events: CommandBarEvents,
}).make({
  init: ($) =>
    $.set({ draft: "", sent: [], recall: null, stashed: "", focused: false }).run(
      ReadComposer.make({ unitId: $.props.unitId }).pipe(
        Command.map((kept) => CommandBarMessage.ReadKept(kept)),
      ),
    ),
  update: ($, message) => {
    const { unitId } = $.props;
    const keep = (draft: string, sent = $.model.sent) =>
      KeepComposer.make({ unitId, draft, sent }).pipe(Command.asNoop);
    return CommandBarMessage.match(message, {
      ReadKept: ({ draft, sent }) =>
        $.evolve({ sent, draft: (typed) => (Str.isEmpty(typed) ? draft : typed) }),
      UpdatedDraft: ({ draft: typed }) => {
        const draft = typed.replaceAll(/[\r\n]/gu, "");
        return $.evolve({ draft, recall: null, stashed: "" }).run(keep(draft));
      },
      PressedRecall: ({ step }) => {
        const { sent, recall, draft, stashed } = $.model;
        const at = recallStep(sent, recall, draft, stashed, step);
        return at === null
          ? $.model
          : $.evolve({ recall: at.recall, stashed: at.stashed, draft: at.command }).run(
              keep(at.command),
            );
      },
      ClickedChip: ({ insert }) =>
        $.evolve({ draft: insert, recall: null, stashed: "" }).run(keep(insert)).run(focusField),
      Submitted: () => {
        const command = $.model.draft.trim();
        if (Str.isEmpty(command) || !isReady($.props)) return $.model;
        const sent = withSent($.model.sent, command);
        return $.evolve({ draft: "", sent, recall: null, stashed: "" })
          .run(keep("", sent))
          .run(
            SendConsoleCommand.make({ params: { unitId }, payload: { command } }).pipe(
              Command.match({
                onSuccess: () => CommandBarMessage.SucceededSend(),
                onFailure: (error) =>
                  CommandBarMessage.FailedSend({ command, problem: problemOf(error) }),
              }),
            ),
          )
          .emit(CommandBarEvents.Sent());
      },
      SucceededSend: () => $.model,
      FailedSend: ({ command, problem }) =>
        $.evolve({ draft: (draft) => (Str.isEmpty(draft) ? command : draft) }).send(
          ToastProvider,
          failureNotice("Could not send the command", problem),
        ),
      ChangedFocus: ({ focused }) => $.evolve({ focused }),
      Focused: () => $.model,
    });
  },
  view: (h, { draft, sent, recall, focused }) => {
    const { phone, chips } = h.props;
    const block = blockOf(h.props);
    const ready = isReady(h.props);
    const canSend = ready && !Str.isEmpty(draft.trim());
    const help = h.id("help");
    const input = (className: string) =>
      Input(h, {
        element: h.input
          .ref(Field)
          .class(className)
          .attrs({
            "aria-label": "Command",
            "aria-describedby": block === null ? undefined : help,
            placeholder: placeholderOf(h.props),
            autocomplete: "off",
            autocapitalize: "none",
            autocorrect: "off",
            spellcheck: "false",
            enterkeyhint: "send",
          })
          .on("focus", CommandBarMessage.ChangedFocus({ focused: true }))
          .on("blur", CommandBarMessage.ChangedFocus({ focused: false }))
          .on("keydown", ({ key }) =>
            key === "ArrowUp"
              ? CommandBarMessage.PressedRecall({ step: -1 })
              : key === "ArrowDown"
                ? CommandBarMessage.PressedRecall({ step: 1 })
                : undefined,
          ),
        props: { disabled: block !== null || h.props.checking, value: draft },
        onUpdate: ({ value }) => CommandBarMessage.UpdatedDraft({ draft: value }),
      });
    const note =
      block === null
        ? null
        : h.p.key("help").id(help).class("px-1 text-xs text-muted-foreground").children(block);
    if (phone) {
      const shortcuts = focused && ready && (chips.length > 0 || sent.length > 0);
      return h.div.class("flex flex-col").children(
        shortcuts
          ? Shortcuts(h, {
              chips,
              hasPrevious: sent.length > 0 && recall !== 0,
              hasNext: recall !== null,
            })
          : null,
        h.form
          .key("form")
          .class(
            "flex flex-col gap-1.5 bg-background px-2.5 pb-safe-2",
            shortcuts ? "pt-1" : "border-t border-border pt-2",
          )
          .on("submit", CommandBarMessage.Submitted(), { preventDefault: true })
          .children(
            h.div.class("flex items-center gap-2").children(
              input(cn(INPUT, "h-11 flex-1 font-mono text-base")),
              PlainButton(h)
                .class(
                  buttonLook({
                    variant: canSend ? "brand" : "outline",
                    className: cn("size-11 px-0", !canSend && "border-transparent bg-secondary"),
                  }),
                )
                .attrs({ type: "submit", "aria-label": "Send" })
                .disabled(!canSend)
                .on("pointerdown", ...keepsFocus)
                .children(Icon(h, "arrowUp", "size-4.5")),
            ),
            note,
          ),
      );
    }
    return h.form
      .class("flex flex-col gap-1.5 border-t border-border p-2")
      .on("submit", CommandBarMessage.Submitted(), { preventDefault: true })
      .children(
        h.div
          .class(
            "flex h-9 w-full min-w-0 items-center rounded-lg border border-input font-mono transition-colors has-[input:disabled]:bg-input/50 has-[input:disabled]:opacity-50 has-[input:focus-visible]:border-ring has-[input:focus-visible]:ring-3 has-[input:focus-visible]:ring-ring/35 dark:bg-input/30 dark:has-[input:disabled]:bg-input/80 pointer-coarse:h-12",
          )
          .children(
            h.span
              .class("shrink-0 pl-2 text-sm font-medium text-muted-foreground select-none")
              .attr("aria-hidden", "true")
              .children(">"),
            input(
              "h-full min-w-0 flex-1 bg-transparent px-1.5 text-base outline-none placeholder:text-muted-foreground disabled:pointer-events-none desk:text-sm",
            ),
            Button(h, {
              type: "submit",
              variant: "ghost",
              size: "xs",
              className:
                "mr-1 font-sans text-muted-foreground pointer-coarse:min-w-11 pointer-coarse:px-3",
              disabled: !canSend,
              children: ["Send", Icon(h, "enter", "size-3")],
            }),
          ),
        note,
      );
  },
});
