import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Subscription, UiSchema, View } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { KeepChoice } from "../browser/localChoices.ts";
import { Button, buttonLook } from "./Button.ts";
import { cn } from "./cn.ts";
import { Icon, type IconName } from "./Icons.ts";
import { Link } from "./Link.ts";
import { LINKED, notice, Notices, type Tone, UNDO, UNDO_TASK } from "./notices.ts";
import { RunUndo } from "./undo.ts";

const TONES = {
  info: { icon: "info", look: "bg-info/10 text-info-foreground" },
  success: { icon: "check", look: "bg-success/10 text-success-foreground" },
  danger: { icon: "alert", look: "bg-destructive/10 text-destructive-foreground" },
} as const satisfies Record<Tone, { readonly icon: IconName; readonly look: string }>;

const toneOf = (type: string | undefined) =>
  type === "success" || type === "danger" ? TONES[type] : TONES.info;

const undoOf = (id: string) => {
  const at = id.lastIndexOf("=");
  return id.startsWith(UNDO) ? { name: id.slice(UNDO.length, at), value: id.slice(at + 1) } : null;
};

const linkOf = (id: string) => {
  const at = id.indexOf("=");
  return id.startsWith(LINKED)
    ? { label: id.slice(LINKED.length, at), path: id.slice(at + 1) }
    : null;
};

const UndoMessage = UiSchema.TaggedEnum({
  ClickedUndo: {},
  Finished: { done: Schema.Boolean, title: Schema.String, detail: Schema.String },
});

const UndoTask = Html.component({
  name: "UndoTask",
  props: Schema.Struct({ id: Schema.String }),
  model: Schema.Struct({ running: Schema.Boolean }),
  message: UndoMessage,
}).make({
  init: () => ({ running: false }),
  update: {
    ClickedUndo: ($) =>
      $.model.running
        ? $.model
        : $.evolve({ running: true }).run(
            RunUndo.make({ id: $.props.id.slice(UNDO_TASK.length) }).pipe(
              Command.map((undone) => UndoMessage.Finished(undone)),
            ),
          ),
    Finished: ($, { done, title, detail }) =>
      $.send(ToastProvider, { _tag: "RequestedClose", id: $.props.id }).send(
        ToastProvider,
        done ? notice("success", title) : notice("danger", title, detail),
      ),
  },
  view: (h, { running }) =>
    Button(h, {
      size: "sm",
      loading: running,
      onPress: UndoMessage.ClickedUndo(),
      children: ["Undo"],
    }),
});

const UndoChoice = Html.component({
  name: "UndoChoice",
  props: Schema.Struct({ id: Schema.String, name: Schema.String, value: Schema.String }),
  model: Schema.Struct({}),
  message: UndoMessage,
}).make({
  init: () => ({}),
  update: {
    Finished: ($) => $.model,
    ClickedUndo: ($) => {
      const { id, name, value } = $.props;
      return $.run(KeepChoice.make({ key: name, value }).pipe(Command.asNoop)).send(ToastProvider, {
        _tag: "RequestedClose",
        id,
      });
    },
  },
  view: (h) => Button(h, { size: "sm", onPress: UndoMessage.ClickedUndo(), children: ["Undo"] }),
});

const LinkMessage = UiSchema.TaggedEnum({ Followed: {} });

const NoticeLink = Html.component({
  name: "NoticeLink",
  props: Schema.Struct({ id: Schema.String, label: Schema.String, path: Schema.String }),
  model: Schema.Struct({}),
  message: LinkMessage,
}).make({
  init: () => ({}),
  update: {
    Followed: ($) => $.send(ToastProvider, { _tag: "RequestedClose", id: $.props.id }),
  },
  view: (h) =>
    Link(h, h.props.path)
      .class(buttonLook({ size: "sm" }))
      .on("click", LinkMessage.Followed())
      .children(h.props.label),
});

const NoticeRelay = Html.component({
  name: "NoticeRelay",
  model: Schema.Null,
  message: ToastProvider.receives,
}).make({
  init: () => null,
  update: ($, request) => $.send(ToastProvider, request),
  subscriptions: () => [
    Subscription.make("notices", Stream.unwrap(Notices.useSync(({ posted }) => posted))),
  ],
  view: () => View.text(""),
});

export const Toaster = <M, const C extends View.Children<M>>(h: Html.H<M>, children: C) =>
  ToastProvider(h, {
    props: { limit: 3, timeout: 6000, swipeDirections: ["right"] },
    view: (provider) =>
      h.div.class("contents").children(
        children,
        NoticeRelay(h, {}),
        provider.viewport(h.div.class("toast-viewport")).children(
          provider.toasts.map((toast) => {
            const undo = undoOf(toast.id);
            const link = linkOf(toast.id);
            return provider.root({ element: h.div.class("toast-root"), toast }).children(
              provider
                .content({
                  element: h.div.class("toast-content flex items-center gap-3 p-3 pr-2"),
                  toast,
                })
                .children(
                  h.span
                    .class(
                      cn(
                        "grid size-6 shrink-0 place-items-center rounded-full [&_svg]:size-3.5",
                        toneOf(toast.type).look,
                      ),
                    )
                    .children(Icon(h, toneOf(toast.type).icon)),
                  h.div.class("min-w-0 flex-1").children(
                    provider
                      .title({
                        element: h.div.class("text-sm leading-5 font-medium wrap-anywhere"),
                        toast,
                      })
                      .children(toast.title),
                    toast.description === undefined
                      ? null
                      : provider
                          .description({
                            element: h.div.class(
                              "mt-0.5 text-xs wrap-anywhere text-muted-foreground",
                            ),
                            toast,
                          })
                          .children(toast.description),
                  ),
                  toast.id.startsWith(UNDO_TASK)
                    ? UndoTask(h, { key: `undo-task-${toast.id}`, props: { id: toast.id } })
                    : null,
                  undo === null
                    ? null
                    : UndoChoice(h, { key: `undo-${toast.id}`, props: { id: toast.id, ...undo } }),
                  link === null
                    ? null
                    : NoticeLink(h, { key: `link-${toast.id}`, props: { id: toast.id, ...link } }),
                  provider
                    .close({
                      element: h.button
                        .class(
                          "touch-target relative grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground focus-ring hover:bg-accent hover:text-foreground motion-safe:transition-colors pointer-coarse:size-9 [&_svg]:size-3.5",
                        )
                        .attr("aria-label", "Dismiss"),
                      toast,
                    })
                    .children(Icon(h, "close")),
                ),
            );
          }),
        ),
      ),
  });
