import { Bytes, Gateway } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { clockTime, statusTone } from "../../node/nodeLogLines.ts";
import { PlainButton } from "../../ui/Button.ts";
import { cn } from "../../ui/cn.ts";
import { CopyValue } from "../../ui/CopyValue.ts";
import { Fold } from "../../ui/Fold.ts";
import { formatExact } from "../../ui/RelativeTime.ts";

const RequestLineMessage = UiSchema.TaggedEnum({ Toggled: { open: Schema.Boolean } });

const durationWords = (ms: number) =>
  ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;

const fieldsOf = (request: Gateway.AccessLogRequest) =>
  [
    ["URL", `${request.host}${request.uri}`],
    ["Time", formatExact(request.at)],
    ["Client", request.clientIp ?? "Not logged"],
    ["Took", `${request.durationMs.toLocaleString("en")} ms`],
    ["Body", `${request.bytes.toLocaleString("en")} bytes`],
  ] as const;

/** One line where there is room. A narrow card gives the path a line of its own. */
export const RequestLine = Html.component({
  name: "RequestLine",
  props: Schema.Struct({ request: Gateway.AccessLogRequest, showHost: Schema.Boolean }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: RequestLineMessage,
}).make({
  init: () => ({ open: false }),
  update: { Toggled: ($, { open }) => $.evolve({ open }) },
  view: (h, { open }) => {
    const { request, showHost } = h.props;
    return Fold(h, {
      key: "request",
      open,
      onToggle: (next) => RequestLineMessage.Toggled({ open: next }),
      root: h.div.class(cn("border-b border-b-border/50 last:border-b-0", open && "bg-muted/30")),
      head: (trigger) => [
        trigger(
          PlainButton(h).class(
            "flex w-full cursor-pointer items-baseline gap-3 px-3 py-1.5 text-left font-mono text-2xs text-muted-foreground tabular-nums focus-ring-inset hover:bg-muted/50 focus-visible:bg-muted/50 @max-xl:flex-wrap @max-xl:gap-y-1 @max-xl:py-2.5 @xl:pointer-coarse:min-h-11 @xl:pointer-coarse:items-center",
          ),
        ).children(
          h.time
            .class("shrink-0 font-mono tabular-nums @max-xl:order-1 @xl:w-13")
            .children(clockTime(request.at)),
          h.span
            .class("min-w-0 flex-1 truncate text-xs text-foreground @max-xl:basis-5/6")
            .children(
              h.span.class("mr-1.5 font-semibold text-foreground/85").children(request.method),
              showHost
                ? h.span.class("text-muted-foreground @max-xl:hidden").children(request.host)
                : null,
              request.uri,
            ),
          h.span
            .class("shrink-0 @max-xl:text-xs")
            .children(
              request.status === 0
                ? h.span
                    .class("text-muted-foreground")
                    .children(
                      "left",
                      h.span.class("sr-only").children(" before the server answered"),
                    )
                : h.span
                    .class("font-semibold", statusTone(request.status))
                    .children(`${request.status}`),
            ),
          h.span
            .class("min-w-0 flex-1 truncate @max-xl:order-1 @xl:hidden")
            .children(showHost ? request.host : null),
          h.span
            .class("shrink-0 text-right @max-xl:order-1 @xl:w-12")
            .children(durationWords(request.durationMs)),
          h.span
            .class("shrink-0 text-right @max-xl:order-1 @xl:w-16")
            .children(Bytes.format(request.bytes)),
        ),
      ],
      children: [
        h.div.class("flex flex-col items-start gap-1 px-3 pt-1 pb-2 @xl:pl-19").children(
          h.dl
            .class("grid grid-cols-fields gap-x-4 gap-y-1.5 font-mono text-xs")
            .children(
              fieldsOf(request).map(([name, value]) =>
                h.div
                  .key(name)
                  .class("contents")
                  .children(
                    h.dt.class("min-w-18 wrap-anywhere text-muted-foreground").children(name),
                    h.dd.class("min-w-0 wrap-anywhere text-foreground/85").children(value),
                  ),
              ),
            ),
          CopyValue(h, {
            key: "line",
            props: { text: Gateway.accessLogLine(request), shown: "Copy line", what: "Line" },
          }),
        ),
      ],
    });
  },
});
