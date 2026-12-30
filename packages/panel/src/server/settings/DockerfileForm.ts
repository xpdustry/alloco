import { Sources } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { BuildArgsEditor } from "../../projects/BuildArgsEditor.ts";
import {
  argsSummary,
  BuildArgDraft,
  changedArgs,
  isBlankArg,
  isEveryArgValid,
} from "../../projects/buildSourceView.ts";
import { Advanced } from "../../ui/Advanced.ts";
import { LazyPending } from "../../ui/LazyPending.ts";
import { dockerfileProblem } from "./unitSourceView.ts";

const FileTextEditor = Component.lazy("FileTextEditor", () =>
  import("../../files/FileTextEditor.ts").then((module) => module.FileTextEditor),
);

const Draft = Schema.Struct({ content: Schema.String, args: Schema.Array(BuildArgDraft) });
type Draft = typeof Draft.Type;

const Message = UiSchema.TaggedEnum({
  EditedContent: { content: Schema.String },
  ChangedArgs: { args: Schema.Array(BuildArgDraft) },
  ToggledAdvanced: { open: Schema.Boolean },
  RequestedSave: {},
});

const Events = UiSchema.TaggedEnum({
  /** Without a source while something in the form stops it. */
  Edited: {
    edited: Schema.Boolean,
    source: Schema.NullOr(Schema.Redacted(Schema.toType(Sources.DeploySource))),
  },
  Submitted: {},
});

const NOTE = "dockerfile-note";
const EXAMPLE = "No files come with it: use ADD <url>, or a heredoc in COPY.";

const withoutBlankArgs = ({ content, args }: Draft): Draft => ({
  content,
  args: args.filter((arg) => !isBlankArg(arg)),
});

/** Edits a Dockerfile that a server is built from without a repository. */
export const DockerfileForm = Html.component({
  name: "DockerfileForm",
  props: Schema.Struct({
    saved: Draft,
    /** False when the arguments could not be read. They then stay as they are. */
    knowsArgs: Schema.Boolean,
    disabled: Schema.Boolean,
  }),
  model: Schema.Struct({
    draft: Draft,
    /** What the draft started from. Arguments that are read later are none it removed. */
    saved: Draft,
    knowsArgs: Schema.Boolean,
    advanced: Schema.Boolean,
  }),
  message: Message,
  events: Events,
}).make({
  init: ({ props }) => ({
    draft: props.saved,
    saved: props.saved,
    knowsArgs: props.knowsArgs,
    advanced: false,
  }),
  update: ($, message) => {
    const edit = (fields: Partial<Draft>) => {
      const { saved } = $.model;
      const draft = { ...$.model.draft, ...fields };
      const { content, args } = withoutBlankArgs(draft);
      const changed = changedArgs(args, saved.args);
      const isValid = dockerfileProblem(content) === null && isEveryArgValid(draft.args);
      return $.evolve({ draft }).emit(
        Events.Edited({
          edited: !Equal.equals(withoutBlankArgs(draft), withoutBlankArgs(saved)),
          source: isValid
            ? Redacted.make({
                kind: "dockerfile",
                dockerfileContent: content,
                ...(changed === undefined ? {} : { args: changed }),
              })
            : null,
        }),
      );
    };
    return Message.match(message, {
      EditedContent: ({ content }) => edit({ content }),
      ChangedArgs: ({ args }) => edit({ args }),
      ToggledAdvanced: ({ open }) => $.evolve({ advanced: open }),
      RequestedSave: () => $.set($.model).emit(Events.Submitted()),
    });
  },
  view: (h, { draft, saved, knowsArgs, advanced }) => {
    const { disabled } = h.props;
    const problem = draft.content === saved.content ? null : dockerfileProblem(draft.content);
    const note = h.id(NOTE);
    return h.div.class("flex min-w-0 flex-col gap-3").children(
      h.div
        .key("content")
        .class(
          "flex h-80 min-w-0 resize-y flex-col overflow-hidden rounded-lg border border-input editor-dense",
        )
        .children(
          FileTextEditor(h, {
            key: "editor",
            props: {
              text: draft.content,
              filename: "Dockerfile",
              label: "Dockerfile",
              describedBy: note,
              readOnly: disabled,
            },
            onEmit: {
              Edited: ({ text }) => Message.EditedContent({ content: text }),
              ChangedHistory: () => undefined,
              ChangedMatches: () => undefined,
              RequestedSave: () => Message.RequestedSave(),
              RequestedFind: () => undefined,
            },
            fallback: (result) => LazyPending(h, result),
          }),
        ),
      h.p
        .key("note")
        .id(note)
        .class("text-xs", problem === null ? "text-muted-foreground" : "text-destructive")
        .children(problem ?? EXAMPLE),
      knowsArgs
        ? Advanced(h, {
            key: "advanced",
            summary: argsSummary(draft.args),
            open: advanced,
            invalid: !isEveryArgValid(draft.args),
            onToggle: (open) => Message.ToggledAdvanced({ open }),
            children: [
              BuildArgsEditor(h, {
                key: "args",
                props: { args: draft.args, disabled },
                onEmit: { Changed: ({ args }) => Message.ChangedArgs({ args }) },
              }),
            ],
          })
        : h.p
            .key("args-unread")
            .class("text-xs text-muted-foreground")
            .children("The build arguments could not be read. A deploy keeps them as they are."),
    );
  },
});
