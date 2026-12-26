import { Builds } from "@alloco/contract";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";

import { PasswordField } from "../account/shared/PasswordField.ts";
import { Button } from "../ui/Button.ts";
import { FormField } from "../ui/FormField.ts";
import { LabelledCheckbox } from "../ui/FormRows.ts";
import { Icon } from "../ui/Icons.ts";
import { addBuildArg, BuildArgDraft, buildArgProblems, isBlankArg } from "./buildSourceView.ts";

export const BuildArgsMessage = UiSchema.TaggedEnum({
  ClickedAdd: {},
  ClickedRemove: { id: Schema.Finite },
  UpdatedName: { id: Schema.Finite, name: Schema.String },
  UpdatedValue: { id: Schema.Finite, value: Schema.Redacted(Schema.String) },
  ToggledSecret: { id: Schema.Finite, secret: Schema.Boolean },
});

export const BuildArgsEvents = UiSchema.TaggedEnum({
  Changed: { args: Schema.Array(BuildArgDraft) },
});

const ArgName = Html.ref("BuildArgName", "input");
const RemoveArg = Html.ref("BuildArgRemove", "button");
const AddArg = Html.ref("BuildArgAdd", "button");

const focus = (ref: ReturnType<typeof ArgName.at> | ReturnType<typeof RemoveArg.at>) =>
  HtmlCommand.Focus.make({ ref, options: { preventScroll: true } }).pipe(Command.asNoop);

const isFull = (args: ReadonlyArray<BuildArgDraft>) =>
  args.filter((arg) => !isBlankArg(arg)).length >= Builds.MAX_BUILD_ARGS;

export const BuildArgsEditor = Html.component({
  name: "BuildArgsEditor",
  props: Schema.Struct({ args: Schema.Array(BuildArgDraft), disabled: Schema.Boolean }),
  model: Schema.Struct({}),
  message: BuildArgsMessage,
  events: BuildArgsEvents,
}).make({
  init: () => ({}),
  update: ($, message) => {
    const { args } = $.props;
    const change = (id: number, fields: Partial<BuildArgDraft>) =>
      $.emit(
        BuildArgsEvents.Changed({
          args: args.map((arg) => (arg.id === id ? { ...arg, ...fields } : arg)),
        }),
      );
    /** A secret kept by the node goes with its name, so a renamed one needs its value again. */
    const redefine = (id: number, fields: Partial<BuildArgDraft>) =>
      change(id, { ...fields, kept: false });
    return BuildArgsMessage.match(message, {
      ClickedAdd: () => {
        if (isFull(args)) return $.model;
        const next = addBuildArg(args);
        const ref = ArgName.at(`${next.at(-1)?.id}`);
        return $.emit(BuildArgsEvents.Changed({ args: next })).run(focus(ref));
      },
      ClickedRemove: ({ id }) => {
        const at = args.findIndex((arg) => arg.id === id);
        const next = args[at + 1] ?? args[at - 1];
        return $.emit(BuildArgsEvents.Changed({ args: args.filter((arg) => arg.id !== id) })).run(
          focus(next === undefined ? AddArg : RemoveArg.at(`${next.id}`)),
        );
      },
      UpdatedName: ({ id, name }) => redefine(id, { name }),
      UpdatedValue: ({ id, value }) => change(id, { value }),
      ToggledSecret: ({ id, secret }) => redefine(id, { secret }),
    });
  },
  view: (h) => {
    const { args, disabled } = h.props;
    const problems = buildArgProblems(args);
    const full = isFull(args);
    const ArgLine = (arg: BuildArgDraft, index: number) => {
      const problem = problems[index] ?? null;
      const name = arg.name.trim();
      const label = Str.isEmpty(name) ? "argument" : name;
      const setValue = (value: string) =>
        BuildArgsMessage.UpdatedValue({ id: arg.id, value: Redacted.make(value) });
      return h.li
        .key(`arg-${arg.id}`)
        .class("flex flex-col gap-1")
        .children(
          h.div.class("flex flex-col gap-2 sm:flex-row sm:items-center").children(
            FormField(h, {
              key: `name-${arg.id}`,
              className: "sm:w-2/5",
              label: `Name of ${label}`,
              unlabelled: true,
              mono: true,
              placeholder: "NAME",
              value: arg.name,
              disabled,
              decorate: (input) =>
                input
                  .ref(ArgName.at(`${arg.id}`))
                  .attr("aria-invalid", problem?.field === "name" ? "true" : undefined),
              onUpdate: (typed) => BuildArgsMessage.UpdatedName({ id: arg.id, name: typed }),
            }),
            h.div
              .key("value")
              .class("min-w-0 flex-1")
              .children(
                arg.secret
                  ? PasswordField(h, {
                      key: `secret-${arg.id}`,
                      props: {
                        label: `Value of ${label}`,
                        unlabelled: true,
                        subject: Str.isEmpty(name) ? "secret" : name,
                        autocomplete: "new-password",
                        value: Redacted.value(arg.value),
                        placeholder: arg.kept ? "Unchanged" : undefined,
                        disabled,
                      },
                      onEmit: { Updated: ({ value }) => setValue(value) },
                    })
                  : FormField(h, {
                      key: `value-${arg.id}`,
                      label: `Value of ${label}`,
                      unlabelled: true,
                      mono: true,
                      placeholder: "value",
                      value: Redacted.value(arg.value),
                      disabled,
                      onUpdate: setValue,
                    }),
              ),
            h.div
              .key("actions")
              .class("flex items-center justify-between gap-1 sm:justify-start")
              .children(
                LabelledCheckbox(h, {
                  key: `is-secret-${arg.id}`,
                  className: "pointer-coarse:min-h-11 pointer-coarse:items-center",
                  label: "Secret",
                  checked: arg.secret,
                  disabled,
                  onToggle: (secret) => BuildArgsMessage.ToggledSecret({ id: arg.id, secret }),
                }),
                Button(h, {
                  variant: "ghost",
                  size: "icon-sm",
                  className: "text-muted-foreground",
                  label: `Remove ${label}`,
                  disabled,
                  onPress: BuildArgsMessage.ClickedRemove({ id: arg.id }),
                  children: [Icon(h, "trash")],
                }).ref(RemoveArg.at(`${arg.id}`)),
              ),
          ),
          problem === null
            ? null
            : h.p
                .key("problem")
                .class("text-xs text-destructive")
                .attr("role", "alert")
                .children(problem.message),
        );
    };
    return h.fieldset.class("flex min-w-0 flex-col gap-2 sm:col-span-3").children(
      h.legend.class("mb-1 text-sm font-medium").children("Build arguments"),
      h.p
        .class("text-xs text-muted-foreground")
        .children(
          h.code("ARG"),
          " values can appear in image history. Tick ",
          h.strong("Secret"),
          " to mount the value only in steps that use ",
          h.code
            .class("inline-block max-w-full wrap-anywhere")
            .children("RUN --mount=type=secret,id=NAME"),
          ".",
        ),
      args.length === 0
        ? null
        : h.ul
            .key("args")
            .class("flex flex-col gap-4 sm:gap-2")
            .attr("aria-label", "Build arguments")
            .children(args.map(ArgLine)),
      h.div
        .key("add")
        .class("flex flex-wrap items-center gap-x-3 gap-y-1")
        .children(
          Button(h, {
            variant: args.length === 0 ? "outline" : "ghost",
            size: "sm",
            className: "w-fit",
            disabled: disabled || full,
            onPress: BuildArgsMessage.ClickedAdd(),
            children: [Icon(h, "plus"), "Add argument"],
          }).ref(AddArg),
          full
            ? h.p
                .class("flex gap-2 text-xs text-muted-foreground")
                .children(
                  h.span
                    .class("tabular-nums")
                    .children(`${Builds.MAX_BUILD_ARGS} / ${Builds.MAX_BUILD_ARGS}`),
                  h.span(`Up to ${Builds.MAX_BUILD_ARGS} arguments per build.`),
                )
            : null,
        ),
    );
  },
});
