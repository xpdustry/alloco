import { Gateway, Ids } from "@alloco/contract";
import type * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import { Command, Component, Mount, type Query, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlMount } from "effect/ui/html";

import { gateOf } from "../account/shared/accessGates.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { daysOf } from "../node/nodeLogLines.ts";
import { Button } from "../ui/Button.ts";
import { Card, PaneBar } from "../ui/Card.ts";
import { ticks } from "../ui/clock.ts";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { FilterField } from "../ui/FilterField.ts";
import { Pills } from "../ui/FormRows.ts";
import { GroupHead } from "../ui/Group.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { SelectField } from "../ui/SelectField.ts";
import { ToolbarToggle } from "../ui/ToolbarToggle.ts";
import { ListAccessLog } from "./ListAccessLog.ts";
import { RequestLine } from "./RequestLine.ts";
import { ListDomains, UnitNetworkLive } from "./unitNetworkApi.ts";
import { UnitSectionsClient } from "./unitSectionsApi.ts";

const ALL = "all";
const SEARCH_PAUSE = Duration.millis(250);
const STATUSES = ["2xx", "3xx", "4xx", "5xx"];
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

const Filter = Schema.Literals(["host", "status", "method"]);

const UnitRequestsMessage = UiSchema.TaggedEnum({
  TypedPath: { text: Schema.String },
  PausedTyping: { text: Schema.String },
  SubmittedPath: {},
  PickedFilter: { filter: Filter, value: Schema.String },
  ClickedClear: {},
  ClickedRefresh: {},
  ClickedOlder: {},
  ReachedEnd: { visible: Schema.Boolean },
  Ticked: { now: Schema.DateTimeUtc },
});
const Message = UnitRequestsMessage;
type H = Html.H<typeof UnitRequestsMessage.Type>;

const WaitForTyping = Command.make(
  "WaitForPathTyping",
  { args: { text: Schema.String } },
  ({ text }) => Effect.as(Effect.sleep(SEARCH_PAUSE), Message.PausedTyping({ text })),
);

const NO_FILTER = { draft: "", path: "", host: "", status: "", method: "" };

const consoleCheck = (unit: Ids.UnitId) => ({ action: "console.read", targets: { unit } }) as const;

const hostnameOf = (host: string) => host.replace(/:\d+$/u, "").toLowerCase();

/** The domains that this server answers on, and those of other servers once a request shows one. */
const hostsOf = (
  domains: ReadonlyArray<Gateway.Domain>,
  requests: ReadonlyArray<Gateway.AccessLogRequest>,
  picked: string,
) =>
  [
    ...new Set([
      ...domains.flatMap((domain) => (domain.kind === "http" ? [domain.hostname] : [])),
      ...requests.map(({ host }) => hostnameOf(host)),
      ...(Str.isEmpty(picked) ? [] : [picked]),
    ]),
  ].toSorted();

const choices = (values: ReadonlyArray<string>, all: string) => [
  { value: ALL, label: all },
  ...values.map((value) => ({ value, label: value })),
];

const FilterSelect = (
  h: H,
  options: {
    readonly filter: typeof Filter.Type;
    readonly label: string;
    readonly all: string;
    readonly value: string;
    readonly values: ReadonlyArray<string>;
    readonly className: string;
  },
) =>
  h.div.class(options.className).children(
    SelectField(h, {
      key: options.filter,
      props: {
        label: options.label,
        value: options.value,
        placeholder: options.label,
        look: "filter",
        options: choices(options.values, options.all),
      },
      onEmit: {
        Picked: ({ value }) => Message.PickedFilter({ filter: options.filter, value }),
      },
    }),
  );

const DayRow = (h: H, heading: { readonly label: string; readonly date: string }) =>
  h.div
    .class(
      "sticky top-screen z-5 flex h-7.5 items-center gap-2 border-b bg-secondary/90 px-3 text-2xs backdrop-blur-xs",
    )
    .children(
      Icon(h, "calendar", "size-3.5 text-muted-foreground"),
      h.span.class("font-semibold text-foreground").children(heading.label),
      h.span.class("text-muted-foreground").children(heading.date),
    );

type MoreTag = Query.More<unknown>["_tag"];

interface Listed {
  readonly items: ReadonlyArray<Gateway.AccessLogRequest>;
  readonly now: DateTime.Utc | null;
  readonly refreshing: boolean;
  readonly showHost: boolean;
}

const RequestList = (h: H, { items, now, refreshing, showHost }: Listed) => {
  const days =
    now === null
      ? []
      : daysOf(items, { now, keyOf: Gateway.accessLogLine, timeOf: ({ at }) => at });
  return h.div
    .class(cn(refreshing && "opacity-60 transition-opacity"))
    .attrs({ role: "list", "aria-label": "Requests, newest first" })
    .children(
      days.map((day) =>
        h.div
          .key(day.key)
          .class("relative")
          .children(
            day.heading === null ? null : DayRow(h, day.heading),
            h.div.class("contents").children(
              day.rows.map(({ key, entry }) =>
                h.div
                  .key(key)
                  .attr("role", "listitem")
                  .children(
                    RequestLine(h, {
                      key,
                      props: {
                        request: entry,
                        showHost,
                      },
                    }),
                  ),
              ),
            ),
          ),
      ),
    );
};

const NoRequests = (h: H, more: MoreTag, filtered: boolean) =>
  more === "End"
    ? EmptyState(h, {
        icon: "globe",
        title: filtered ? "No requests match" : "No requests yet",
        className: "m-4",
        ...(filtered
          ? {
              action: [
                Button(h, {
                  size: "sm",
                  onPress: Message.ClickedClear(),
                  children: ["Show every request"],
                }),
              ],
            }
          : {
              description:
                "Requests show here once the gateway answers one on this server's domains.",
            }),
      })
    : EmptyState(h, {
        icon: "search",
        title: more === "Failed" ? "Nothing found so far" : "Looking further back…",
        className: "m-4",
      });

const ListEnd = (h: H, more: MoreTag, pages: number) => {
  if (more === "End")
    return h.p
      .class("border-t px-3 py-2.5 text-center text-2xs text-muted-foreground")
      .children("Nothing older is kept.");
  if (more === "Failed")
    return h.div
      .class(
        "flex items-center justify-center gap-2 border-t px-3 py-2 text-xs text-muted-foreground",
      )
      .children(
        "Could not load older requests.",
        Button(h, {
          size: "sm",
          onPress: Message.ClickedOlder(),
          children: ["Retry"],
        }),
      );
  return h.div
    .key(`end:${pages}`)
    .class("flex h-10 items-center justify-center gap-2 border-t text-2xs text-muted-foreground")
    .onMount(
      HtmlMount.OnScreen({ rootMargin: "240px" }).pipe(
        Mount.map((visible) => Message.ReachedEnd({ visible })),
      ),
    )
    .children(more === "Loading" ? [Spinner(h, "size-3.5"), "Loading older requests"] : null);
};

const UnitRequestsPanelNoDeps = Html.component({
  name: "UnitRequestsPanel",
  props: Schema.Struct({ unitId: Ids.UnitId }),
  model: Schema.Struct({
    draft: Schema.String,
    path: Schema.String,
    host: Schema.String,
    status: Schema.String,
    method: Schema.String,
    now: Schema.NullOr(Schema.DateTimeUtc),
  }),
  message: Message,
  queries: {
    domains: { query: ListDomains, args: ({ props }) => ({ params: { unitId: props.unitId } }) },
    rights: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: [consoleCheck(props.unitId)] }),
    },
    requests: {
      query: ListAccessLog,
      args: ({ props, model, queries }) => {
        const list = retainedQueryValue(queries.domains);
        const routed =
          list !== null &&
          (list.domains.some(({ kind }) => kind === "http") ||
            (list.routedPortIds?.length ?? 0) > 0);
        if (!routed || !gateOf(queries.rights, consoleCheck(props.unitId)).allowed)
          return undefined;
        const { host, status, method, path } = model;
        return { unitId: props.unitId, host, status, method, path };
      },
    },
  },
}).make({
  init: () => ({ ...NO_FILTER, now: null }),
  update: {
    TypedPath: ($, { text }) =>
      Str.isEmpty(text.trim())
        ? $.evolve({ draft: text, path: "" })
        : $.evolve({ draft: text }).run(WaitForTyping.make({ text })),
    PausedTyping: ($, { text }) =>
      text === $.model.draft ? $.evolve({ path: text.trim() }) : $.model,
    SubmittedPath: ($) => $.evolve({ path: $.model.draft.trim() }),
    PickedFilter: ($, { filter, value }) => $.evolve({ [filter]: value === ALL ? "" : value }),
    ClickedClear: ($) => $.evolve(NO_FILTER),
    ClickedRefresh: ($) => $.reset("requests"),
    ClickedOlder: ($) => $.loadMore("requests"),
    ReachedEnd: ($, { visible }) => (visible ? $.loadMore("requests") : $.model),
    Ticked: ($, { now }) => $.evolve({ now }),
  },
  subscriptions: () => [
    Subscription.make(
      "clock",
      Stream.map(ticks, (now) => Message.Ticked({ now })),
    ),
  ],
  view: (h, model) => {
    const { requests: log } = h.queries;
    const list = retainedQueryValue(h.queries.domains);
    const routed =
      list !== null &&
      (list.domains.some(({ kind }) => kind === "http") || (list.routedPortIds?.length ?? 0) > 0);
    if (!routed || !gateOf(h.queries.rights, consoleCheck(h.props.unitId)).allowed)
      return h.div.attr("hidden", "");
    const read = retainedQueryValue(log);
    const hosts = hostsOf(list.domains, read?.items ?? [], model.host);
    const refreshing = log.waiting && read?.more._tag !== "Loading";
    const filtered = [model.host, model.status, model.method, model.path].some(Str.isNonEmpty);
    return h.section
      .class("flex min-w-0 flex-col gap-3")
      .attr("aria-labelledby", h.id("requests"))
      .children(
        GroupHead(h, {
          id: h.id("requests"),
          icon: "pulse",
          title: "Requests",
          description: "What the gateway answered on this server's domains, newest first.",
        }),
        Card(h, "@container").children(
          PaneBar(h, "min-w-0 flex-wrap").children(
            h.form
              .class("min-w-40 flex-1 @4xl:max-w-64")
              .attr("role", "search")
              .on("submit", Message.SubmittedPath(), { preventDefault: true })
              .children(
                FilterField(h, {
                  label: "Filter by path",
                  placeholder: "Path or query…",
                  value: model.draft,
                  onUpdate: (text) => Message.TypedPath({ text }),
                }),
              ),
            h.div
              .class(
                "flex min-w-0 gap-2 @max-4xl:order-last @max-4xl:basis-full @max-xs:flex-wrap @4xl:contents pointer-coarse:@max-4xl:mx-1.5 @max-xs:pointer-coarse:gap-y-0",
              )
              .children(
                FilterSelect(h, {
                  filter: "host",
                  label: "Domain",
                  all: "All domains",
                  value: model.host,
                  values: hosts,
                  className: "min-w-0 @max-4xl:flex-3 @max-xs:basis-full @4xl:w-44",
                }),
                h.div.class("@max-4xl:hidden").children(
                  Pills(h, {
                    key: "status-pills",
                    label: "Status",
                    value: Str.isEmpty(model.status) ? ALL : model.status,
                    items: choices(STATUSES, "All"),
                    onPick: (value) => Message.PickedFilter({ filter: "status", value }),
                  }),
                ),
                FilterSelect(h, {
                  filter: "status",
                  label: "Status",
                  all: "Any status",
                  value: model.status,
                  values: STATUSES,
                  className: "min-w-24 @max-4xl:flex-2 @4xl:hidden",
                }),
                FilterSelect(h, {
                  filter: "method",
                  label: "Method",
                  all: "Any method",
                  value: model.method,
                  values: METHODS,
                  className: "min-w-24 @max-4xl:flex-2 @4xl:w-28",
                }),
              ),
            h.div.class("@4xl:ml-auto @max-4xl:pointer-coarse:-ml-1.5").children(
              ToolbarToggle(h, {
                key: "refresh",
                props: {
                  label: "Refresh",
                  icon: "refresh",
                  iconClass: refreshing ? "animate-spin motion-reduce:animate-none" : "",
                  outline: true,
                  busy: refreshing,
                },
                onEmit: { Pressed: () => Message.ClickedRefresh() },
              }),
            ),
          ),
          h.div.class("contents").children(
            ReadState(h, {
              result: log,
              what: "the requests",
              className: "p-4",
              onRetry: Message.ClickedRefresh(),
              children: ({ pages, more }) => {
                const items = pages.flatMap(({ requests }) => requests);
                const showHost = Str.isEmpty(model.host) && hosts.length > 1;
                return [
                  items.length === 0
                    ? NoRequests(h, more._tag, filtered)
                    : RequestList(h, { items, now: model.now, refreshing, showHost }),
                  more._tag === "End" && items.length === 0
                    ? null
                    : ListEnd(h, more._tag, pages.length),
                ];
              },
            }),
          ),
        ),
      );
  },
});

export const UnitRequestsPanel = UnitRequestsPanelNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(UnitNetworkLive, ListAccessLog.layerLive).pipe(
      Layer.provide(UnitSectionsClient.layer),
    ),
  ),
);
