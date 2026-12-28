import { System } from "@alloco/contract";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { Button, PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { CopyText } from "../ui/CopyValue.ts";
import { Folding } from "../ui/Fold.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import {
  annotationsOf,
  clockTime,
  contextOf,
  levelOf,
  type LoggedRequest,
  type LogLevel,
  type LogPair,
  markedText,
  requestOf,
  statusTone,
  timeOf,
  TRAILING,
} from "./nodeLogLines.ts";

type Entry = System.SystemLogEntry;

const CopyLogLineMessage = UiSchema.TaggedEnum({
  ClickedCopy: {},
  SettledCopy: { copied: Schema.Boolean },
});

const CopyLogLine = Html.component({
  name: "CopyLogLine",
  props: Schema.Struct({ text: Schema.String }),
  model: Schema.Struct({}),
  message: CopyLogLineMessage,
}).make({
  init: () => ({}),
  update: {
    ClickedCopy: ($) =>
      $.run(
        CopyText.make({ text: Redacted.make($.props.text) }).pipe(
          Command.map((copied) => CopyLogLineMessage.SettledCopy({ copied })),
        ),
      ),
    SettledCopy: ($, { copied }) =>
      $.send(
        ToastProvider,
        copied ? notice("success", "JSON copied") : notice("danger", "Could not copy to clipboard"),
      ),
  },
  view: (h) =>
    Button(h, {
      variant: "ghost",
      size: "sm",
      className: "text-xs",
      onPress: CopyLogLineMessage.ClickedCopy(),
      children: [Icon(h, "copy"), "Copy JSON"],
    }),
});

const NodeLogLineMessage = UiSchema.TaggedEnum({ Toggled: { open: Schema.Boolean } });
const Message = NodeLogLineMessage;
type Message = typeof Message.Type;

const RAIL: Readonly<Record<LogLevel, string>> = {
  DEBUG: "border-l-muted-foreground/35",
  INFO: "border-l-info/35",
  WARN: "border-l-warning",
  ERROR: "border-l-destructive",
};

const REQUEST_FIELDS = new Set(["method", "path", "status", "durationMs"]);

const Marked = (h: Html.H<Message>, text: string, search: string) =>
  markedText(text, search).map((piece) =>
    piece.matches
      ? h.mark
          .key(`${piece.at}`)
          .class("rounded-sm bg-warning/30 text-foreground")
          .children(piece.text)
      : h.span.key(`${piece.at}`).children(piece.text),
  );

const Headline = (
  h: Html.H<Message>,
  entry: Entry,
  request: LoggedRequest | null,
  search: string,
) =>
  request === null
    ? h.span(Marked(h, entry.message, search))
    : h.span(
        h.span
          .class("mr-1.5 font-semibold text-foreground/85")
          .children(Marked(h, request.method, search)),
        h.span(Marked(h, request.path, search)),
      );

const Aside = (
  h: Html.H<Message>,
  options: {
    readonly took: number | null;
    readonly cause: string | null;
    readonly pairs: ReadonlyArray<LogPair>;
    readonly search: string;
    readonly clip: string;
  },
) => {
  const { took, cause, pairs, search, clip } = options;
  if (pairs.length === 0 && cause === null && took === null) return null;
  const onPhones = took !== null || cause !== null || pairs.some(([name]) => !TRAILING.has(name));
  return h.span
    .class(
      cn(
        "min-w-0 font-mono text-2xs text-muted-foreground sm:flex-1 phone:line-clamp-2",
        clip,
        !onPhones && "max-sm:hidden",
      ),
    )
    .children(
      took === null ? null : h.span.class("mr-2 tabular-nums sm:hidden").children(`${took}ms`),
      cause === null
        ? null
        : h.span
            .class("mr-2 text-destructive-foreground")
            .children(Marked(h, cause.split("\n")[0] ?? "", search)),
      h.span.class("contents").children(
        pairs.map(([name, value]) =>
          h.span
            .key(name)
            .class("mr-2", TRAILING.has(name) && "max-sm:hidden")
            .children(
              h.span.class("text-muted-foreground").children(h.span(Marked(h, name, search)), "="),
              h.span(Marked(h, value, search)),
            ),
        ),
      ),
    );
};

const Outcome = (h: Html.H<Message>, request: LoggedRequest | null) =>
  request === null || (request.status === null && request.durationMs === null)
    ? null
    : h.span
        .class("shrink-0 font-mono text-2xs whitespace-nowrap text-muted-foreground tabular-nums")
        .children(
          request.status === null
            ? null
            : h.span
                .class("font-semibold", statusTone(request.status))
                .children(`${request.status}`),
          request.durationMs === null
            ? null
            : h.span.class("max-sm:hidden").children(` ${request.durationMs}ms`),
        );

const Fields = (h: Html.H<Message>, pairs: ReadonlyArray<LogPair>, label?: string) =>
  h.dl
    .class("grid grid-cols-fields gap-x-4 gap-y-1.5 font-mono text-xs")
    .attr("aria-label", label)
    .children(
      pairs.map(([name, value]) =>
        h.div
          .key(name)
          .class("contents")
          .children(
            h.dt.class("min-w-18 wrap-anywhere text-muted-foreground").children(name),
            h.dd.class("min-w-0 wrap-anywhere text-foreground/85").children(value),
          ),
      ),
    );

const Detail = (h: Html.H<Message>, entry: Entry, wrap: boolean) => {
  const fields = annotationsOf(entry);
  const context = contextOf(entry);
  const at = timeOf(entry);
  return h.div
    .class("grid grid-cols-1 gap-2.5 border-t border-border/60 py-2 pr-2 pl-3 sm:pr-3 sm:pl-19")
    .children(
      h.div
        .class("flex min-h-6 items-center gap-1")
        .children(
          h.p
            .class("min-w-0 text-xs text-muted-foreground")
            .children(
              entry.level === null
                ? null
                : h.span.class("mr-2 font-mono font-medium text-foreground").children(entry.level),
              at === null ? "Logged without a time" : "Logged ",
              at === null ? null : RelativeTime(h, { key: "logged", props: { at } }),
            ),
          CopyLogLine(h, { key: "copy", props: { text: entry.raw } }),
        ),
      fields.length === 0 ? null : Fields(h, fields),
      context.length === 0
        ? null
        : h.div.class("border-t border-border/60 pt-2").children(Fields(h, context, "Context")),
      entry.cause === null
        ? null
        : h.pre
            .class(
              "max-h-60 overflow-auto rounded-md bg-muted/60 px-2.5 py-2 font-mono text-2xs text-destructive-foreground",
              wrap ? "wrap-anywhere whitespace-pre-wrap" : "whitespace-pre",
            )
            .children(entry.cause),
    );
};

export const NodeLogLine = Html.component({
  name: "NodeLogLine",
  props: Schema.Struct({
    entry: System.SystemLogEntry,
    search: Schema.String,
    wrap: Schema.Boolean,
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: Message,
}).make({
  init: () => ({ open: false }),
  update: { Toggled: ($, { open }) => $.evolve({ open }) },
  view: (h, { open }) => {
    const { entry, search, wrap } = h.props;
    const at = timeOf(entry);
    const request = requestOf(entry);
    const pairs = annotationsOf(entry).filter(
      ([name]) => request === null || !(REQUEST_FIELDS.has(name) || TRAILING.has(name)),
    );
    const clip = wrap ? "wrap-anywhere" : "truncate";
    return Folding(h, {
      key: "line",
      open,
      onToggle: (next) => Message.Toggled({ open: next }),
      view: (fold) =>
        fold
          .root(
            h.div.class(
              cn(
                "border-b border-l-2 border-b-border/50 in-last:border-b-0",
                RAIL[levelOf(entry)],
                open && "bg-muted/30",
              ),
            ),
          )
          .children(
            fold
              .trigger(
                PlainButton(h).class(
                  "flex w-full cursor-pointer items-baseline gap-2 py-1.5 pr-2.5 pl-3 text-left focus-ring-inset hover:bg-muted/50 focus-visible:bg-muted/50 sm:gap-3 sm:pr-3 pointer-coarse:min-h-11",
                ),
              )
              .children(
                h.span
                  .class("w-13 shrink-0 font-mono text-2xs text-muted-foreground tabular-nums")
                  .children(at === null ? (entry.timestamp ?? "–") : clockTime(at)),
                entry.level === null ? null : h.span.class("sr-only").children(entry.level),
                h.span
                  .class(
                    cn(
                      "flex min-w-0 flex-1 flex-col gap-px sm:flex-row sm:items-baseline sm:gap-3",
                      wrap && "sm:flex-wrap sm:gap-y-0.5",
                    ),
                  )
                  .children(
                    h.span
                      .class(cn("font-mono text-xs font-medium text-foreground sm:max-w-3/5", clip))
                      .children(Headline(h, entry, request, search)),
                    Aside(h, {
                      took: request?.durationMs ?? null,
                      cause: Str.isEmpty(entry.cause ?? "") ? null : entry.cause,
                      pairs,
                      search,
                      clip,
                    }),
                  ),
                Outcome(h, request),
              ),
            fold
              .panel(h.div.attr("data-slot", "disclosure-panel"))
              ?.children(h.div(Detail(h, entry, wrap))) ?? null,
          ),
    });
  },
});
