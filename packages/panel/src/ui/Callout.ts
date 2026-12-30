import * as Schema from "effect/Schema";
import { Command, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";

import { RetryReads } from "../api/refetch.ts";
import { Button } from "./Button.ts";
import { Icon, type IconName, Spinner } from "./Icons.ts";
import { type Problem, problemOf, problemUnder } from "./problem.ts";

const TONES = {
  note: {
    icon: "hint",
    look: "border-note-border bg-note-surface [--alert-ink:var(--note)] [--alert-title:var(--foreground)]",
  },
  info: {
    icon: "info",
    look: "border-info-border bg-info-surface [--alert-ink:var(--info-foreground)]",
  },
  success: {
    icon: "success",
    look: "border-success-border bg-success-surface [--alert-ink:var(--success-foreground)]",
  },
  warning: {
    icon: "alert",
    look: "border-warning-border bg-warning-surface [--alert-ink:var(--warning-foreground)]",
  },
  danger: {
    icon: "error",
    look: "border-destructive-border bg-destructive-surface [--alert-ink:var(--destructive-foreground)]",
  },
} as const satisfies Record<string, { readonly icon: IconName; readonly look: string }>;

export type CalloutTone = keyof typeof TONES;

/** A message: what happened in `title`, then at most two short sentences, then one main action. */
export const Callout = <
  M,
  const C extends View.Children<M> = [],
  const A extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: {
    readonly tone: CalloutTone;
    readonly title: string;
    readonly busy?: boolean;
    readonly raised?: boolean;
    readonly children?: C;
    readonly actions?: A;
  },
) =>
  h.div
    .class(
      "relative rounded-xl border px-4 py-3.5 text-sm text-callout-body in-data-[slot=card]:rounded-lg",
      TONES[options.tone].look,
    )
    .attrs({
      "data-slot": "alert",
      "data-layout": "block",
      role: options.raised === true ? "alert" : "status",
    })
    .children(
      h.div
        .attr("data-slot", "alert-grid")
        .children(
          h.div
            .attr("data-slot", "alert-lead")
            .children(
              options.busy === true
                ? Spinner(h, "size-4.5")
                : Icon(h, TONES[options.tone].icon, "size-4.5"),
              h.div
                .class("font-semibold tracking-tight wrap-anywhere")
                .attr("data-slot", "alert-title")
                .children(options.title),
              options.children === undefined
                ? null
                : h.div
                    .class("min-w-0 wrap-anywhere [&_p]:leading-relaxed [&>*+*]:mt-1")
                    .attr("data-slot", "alert-description")
                    .children(options.children),
            ),
          options.actions === undefined
            ? null
            : h.div
                .class("flex flex-wrap items-center gap-2 empty:hidden")
                .attr("data-slot", "alert-action")
                .children(options.actions),
        ),
    );

/** A hint of one line for cards, rows and fields, with the actions at its end. More takes a `Callout`. */
export const InlineCallout = <M, const A extends View.Children<M> = []>(
  h: Html.H<M>,
  options: { readonly tone: CalloutTone; readonly text: string; readonly actions?: A },
) =>
  h.div
    .class(
      "relative flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-md border px-3 py-2 text-xs text-callout-body",
      TONES[options.tone].look,
    )
    .attrs({ "data-slot": "alert", "data-layout": "inline", role: "status" })
    .children(
      h.div
        .class("flex min-w-0 flex-1 basis-48 items-start gap-2")
        .attr("data-slot", "alert-lead")
        .children(
          Icon(h, TONES[options.tone].icon, "size-3.5"),
          h.div.class("min-w-0 flex-1 wrap-anywhere").children(options.text),
        ),
      options.actions === undefined
        ? null
        : h.div
            .class("flex flex-wrap items-center gap-2 empty:hidden pointer-coarse:-my-1.5")
            .attr("data-slot", "alert-action")
            .children(options.actions),
    );

const pointsOf = <M>(h: Html.H<M>, [point, ...rest]: ReadonlyArray<string>) => {
  if (point === undefined) return null;
  return rest.length === 0
    ? h.p.class("text-xs text-muted-foreground").children(point)
    : h.ul
        .class("list-disc pl-4 text-xs text-muted-foreground")
        .children([point, ...rest].map((each) => h.li.key(each).children(each)));
};

const explain = <M>(h: Html.H<M>, problem: Problem) => [
  problem.detail === null
    ? null
    : h.p.class("text-xs text-muted-foreground").children(problem.detail),
  pointsOf(h, problem.points ?? []),
  problem.requestId === null
    ? null
    : h.p
        .class("text-2xs text-muted-foreground")
        .children(
          "Reference ",
          h.span.class("font-mono wrap-anywhere select-all").children(problem.requestId),
        ),
];

const RetryButtonMessage = UiSchema.TaggedEnum({ Pressed: {} });

export const RetryButton = Html.component({
  name: "RetryButton",
  props: Schema.Struct({ pending: Schema.Boolean }),
  model: Schema.Struct({}),
  message: RetryButtonMessage,
}).make({
  init: () => ({}),
  update: {
    Pressed: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h) =>
    Button(h, {
      size: "sm",
      loading: h.props.pending,
      onPress: RetryButtonMessage.Pressed(),
      children: ["Try again"],
    }),
});

export const ProblemBanner = <M>(
  h: Html.H<M>,
  options: {
    readonly error: unknown;
    readonly title?: string;
    readonly raised?: boolean;
    readonly retry?: {
      /** Omit to automatically run `RetryReads` when pressed. */
      readonly onPress?: M;
      readonly pending: boolean;
      readonly key?: string;
      /** Nothing reads it again once the person has the right, so a refusal keeps its button too. */
      readonly untracked?: boolean;
    };
  },
) => {
  const problem = problemOf(options.error);
  const shown = options.title === undefined ? problem : problemUnder(options.title, problem);
  const raised = options.raised ?? true;
  const callout = Callout(h, {
    tone: "danger",
    raised,
    title: shown.title,
    children: explain(h, shown),
    actions:
      options.retry === undefined || (problem.denied === true && options.retry.untracked !== true)
        ? []
        : options.retry.onPress === undefined
          ? [
              RetryButton(h, {
                key: options.retry.key ?? `retry:${shown.title}`,
                props: { pending: options.retry.pending },
              }),
            ]
          : [
              Button(h, {
                size: "sm",
                loading: options.retry.pending,
                onPress: options.retry.onPress,
                children: ["Try again"],
              }),
            ],
  });
  if (options.retry === undefined || problem.unreachable !== true) return callout;
  // The shell says once that the connection is cut. `lostReads.css` keeps every read quiet meanwhile.
  return raised
    ? h.div
        .attr("data-lost-read", "first")
        .children(
          h.div
            .class("lost-read-wait place-items-center py-10")
            .children(Spinner(h, "text-muted-foreground")),
          callout,
        )
    : callout.attr("data-lost-read", "refresh");
};
