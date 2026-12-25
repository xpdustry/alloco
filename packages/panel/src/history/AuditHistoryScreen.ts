import { Access, HistoryVerbs, Ids, Runtime } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ListOrganisations } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, ListMemberships } from "../api/sharedQueries.ts";
import { checking, gatesOf } from "../operations/accessChecks.ts";
import { CheckField } from "../operations/CheckField.ts";
import { ListOperations } from "../operations/operationsApi.ts";
import { OperationsFeed } from "../operations/OperationsFeedScreen.ts";
import { PagedList } from "../operations/PagedList.ts";
import { placeQueries, placesOf } from "../operations/placeChoices.ts";
import { Button, buttonLook, PlainButton } from "../ui/Button.ts";
import { Card } from "../ui/Card.ts";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { FilterField } from "../ui/FilterField.ts";
import { Fold } from "../ui/Fold.ts";
import { Icon } from "../ui/Icons.ts";
import { LazyPending } from "../ui/LazyPending.ts";
import { Page } from "../ui/Page.ts";
import { nowStream } from "../ui/RelativeTime.ts";
import { SelectField, type SelectOption } from "../ui/SelectField.ts";
import { Viewport } from "../ui/Viewport.ts";
import { ActivityFeed } from "./ActivityFeed.ts";
import {
  ActivityFilters,
  categoryOptions,
  countOf,
  NO_FILTERS,
  projectOptions,
  serverOptions,
  settled,
  targetOf,
} from "./activityFilters.ts";
import { ListHistory, ListHistoryPeople } from "./historyApi.ts";
import { collapse, summarize } from "./historyTimeline.ts";

const RunHistory = Component.lazy("RunHistory", () =>
  import("../server/RunHistory.ts").then((module) => module.RunHistory),
);

const SEARCH_PAUSE = "200 millis";

const AuditHistoryMessage = UiSchema.TaggedEnum({
  Ticked: { now: Schema.DateTimeUtc },
  ToggledFilters: { open: Schema.Boolean },
  ChangedFilters: { filters: ActivityFilters },
  TypedSearch: { text: Schema.String },
  PausedTyping: { text: Schema.String },
  ToggledEntries: { ids: Schema.Array(Schema.String), open: Schema.Boolean },
  ToggledExtra: {},
  ClickedClear: {},
  ClickedLoadMore: {},
  ClickedRetry: {},
});
type AuditHistoryMessage = typeof AuditHistoryMessage.Type;
type H = Html.H<AuditHistoryMessage>;

const WaitForTyping = Command.make("WaitForTyping", {}, () => Effect.sleep(SEARCH_PAUSE));

const Extra = Schema.Literals(["operations", "runs"]);
type Extra = typeof Extra.Type;

const EXTRAS = {
  operations: { label: "Operations", short: "Ops", icon: "workflow" },
  runs: { label: "Runs", short: "Runs", icon: "history" },
} as const;

const isProjectId = Schema.is(Ids.ProjectId);
const isUnitId = Schema.is(Ids.UnitId);
const isPersonId = Schema.is(Ids.PersonId);

const Select = (
  h: H,
  options: {
    readonly key: string;
    readonly label: string;
    readonly options: ReadonlyArray<SelectOption>;
    readonly value: string | null;
    readonly missing: string;
    readonly onPick: (value: string) => ActivityFilters;
  },
) =>
  SelectField(h, {
    key: options.key,
    props: {
      label: options.label,
      options: options.options,
      value: options.value ?? "",
      placeholder: options.missing,
    },
    onEmit: {
      Picked: ({ value }) => AuditHistoryMessage.ChangedFilters({ filters: options.onPick(value) }),
    },
  });

export const AuditHistory = Html.component({
  name: "AuditHistory",
  props: Schema.Struct({
    scope: Runtime.Place,
    /** What a server or a project keeps beside its activity. */
    extra: Schema.optionalKey(Extra),
  }),
  model: Schema.Struct({
    now: Schema.NullOr(Schema.DateTimeUtc),
    filters: ActivityFilters,
    input: Schema.String,
    search: Schema.String,
    opened: Schema.Array(Schema.String),
    filtersOpen: Schema.Boolean,
    showsExtra: Schema.Boolean,
  }),
  message: AuditHistoryMessage,
  queries: {
    ...placeQueries,
    listing: {
      query: CheckAccess,
      args: ({ props: { scope } }) =>
        checking(
          scope === "node"
            ? [{ action: "person.list", targets: {} }]
            : [
                { action: "member.list", targets: { scope } },
                { action: "member.list", targets: { scope: Access.NODE_SCOPE } },
              ],
        ),
    },
    accounts: {
      query: ListHistoryPeople,
      args: ({ props, queries }) =>
        props.scope === "node" && gatesOf(queries.listing)(0).allowed ? {} : undefined,
    },
    members: {
      query: ListMemberships,
      args: ({ props: { scope }, queries }) =>
        scope !== "node" && gatesOf(queries.listing)(0).allowed ? { query: { scope } } : undefined,
    },
    nodeMembers: {
      query: ListMemberships,
      args: ({ props: { scope }, queries }) => {
        const gate = gatesOf(queries.listing);
        return scope !== "node" && gate(0).allowed && gate(1).allowed
          ? { query: { scope: "node" as const } }
          : undefined;
      },
    },
    history: {
      query: ListHistory,
      args: ({ props, model: { filters, search }, queries }) => ({
        scope: targetOf(props.scope, filters),
        category: filters.category,
        // Without the right to list people, a choice made before no longer narrows the feed.
        person: gatesOf(queries.listing)(0).allowed ? filters.person : null,
        search: search === "" ? null : search,
      }),
    },
    stuck: {
      query: ListOperations,
      args: ({ props }) =>
        props.extra === "operations"
          ? { scope: props.scope, state: "needs_attention" as const }
          : undefined,
    },
    running: {
      query: ListOperations,
      args: ({ props }) =>
        props.extra === "operations"
          ? { scope: props.scope, state: "running" as const }
          : undefined,
    },
  },
}).make({
  init: () => ({
    now: null,
    filters: NO_FILTERS,
    input: "",
    search: "",
    opened: [],
    filtersOpen: false,
    showsExtra: false,
  }),
  subscriptions: () => [nowStream((now) => AuditHistoryMessage.Ticked({ now }))],
  update: {
    Ticked: ($, { now }) => $.evolve({ now }),
    ToggledFilters: ($, { open }) => $.evolve({ filtersOpen: open }),
    ChangedFilters: ($, { filters }) => $.evolve({ filters: settled($.props.scope, filters) }),
    TypedSearch: ($, { text }) => {
      const input = text.slice(0, HistoryVerbs.SEARCH_LIMIT);
      return input.trim() === ""
        ? $.evolve({ input, search: "" })
        : $.evolve({ input }).run(
            WaitForTyping.make().pipe(
              Command.map(() => AuditHistoryMessage.PausedTyping({ text: input })),
            ),
          );
    },
    PausedTyping: ($, { text }) =>
      text === $.model.input ? $.evolve({ search: text.trim() }) : $.model,
    ToggledEntries: ($, { ids, open }) =>
      $.evolve({
        opened: (opened) =>
          open ? [...opened, ...ids] : opened.filter((each) => !ids.includes(each)),
      }),
    ToggledExtra: ($) => $.evolve({ showsExtra: (shown) => !shown }),
    ClickedClear: ($) => $.evolve({ filters: NO_FILTERS, input: "", search: "" }),
    ClickedLoadMore: ($) => $.loadMore("history"),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const { queries } = h;
    const { scope, extra } = h.props;
    const { filters, search, showsExtra } = model;
    const places = placesOf(queries);
    const target = targetOf(scope, filters);
    const here = scope.startsWith("unit:") ? scope.slice("unit:".length) : null;
    const named = scope.startsWith("project:")
      ? { ...places, known: places.known.map((place) => ({ ...place, project: null })) }
      : places;
    const gate = gatesOf(queries.listing);
    const people = new Map(
      [
        ...(retainedQueryValue(queries.accounts)?.people ?? []),
        ...(retainedQueryValue(queries.members)?.memberships ?? []).map(({ person }) => person),
        ...(retainedQueryValue(queries.nodeMembers)?.memberships ?? [])
          .filter((each) => each.scope === Access.NODE_SCOPE)
          .map(({ person }) => person),
      ].map(({ id, username }) => [id, username]),
    );
    const listsPeople = gate(0).allowed;
    const count = countOf(listsPeople ? filters : { ...filters, person: null });
    const pending = model.input.trim() !== search;
    const extraLook = extra === undefined ? null : EXTRAS[extra];

    const selects = [
      scope.startsWith("org:")
        ? Select(h, {
            key: "project",
            label: "Project",
            options: projectOptions(places, scope),
            value: filters.project,
            missing: "Unknown project",
            onPick: (value) => ({
              ...filters,
              project: isProjectId(value) ? value : null,
              server: null,
            }),
          })
        : null,
      scope.startsWith("org:") || scope.startsWith("project:")
        ? Select(h, {
            key: "server",
            label: "Server",
            options: serverOptions(places, scope, filters.project),
            value: filters.server,
            missing: "Unknown server",
            onPick: (value) => ({ ...filters, server: isUnitId(value) ? value : null }),
          })
        : null,
      Select(h, {
        key: "category",
        label: "Event type",
        options: categoryOptions(target),
        value: filters.category,
        missing: "All types",
        onPick: (value) => ({
          ...filters,
          category: HistoryVerbs.categories.find((each) => each === value) ?? null,
        }),
      }),
      listsPeople
        ? Select(h, {
            key: "person",
            label: "Person",
            options: [
              { value: "", label: "Everyone" },
              ...Array.from(people, ([value, label]) => ({ value, label })).toSorted((a, b) =>
                a.label.localeCompare(b.label),
              ),
            ],
            value: filters.person,
            missing: "Unknown person",
            onPick: (value) => ({ ...filters, person: isPersonId(value) ? value : null }),
          })
        : null,
    ];

    const toolbar = Fold(h, {
      key: "toolbar",
      open: model.filtersOpen && !showsExtra,
      onToggle: (open) => AuditHistoryMessage.ToggledFilters({ open }),
      root: h.div.class("@container flex flex-col").attr("data-slot", "group-head"),
      head: (trigger) => [
        h.div
          .class("flex min-w-0 items-center gap-2")
          .attr("data-slot", "group-toolbar")
          .children(
            showsExtra
              ? null
              : FilterField(h, {
                  label: "Search activity",
                  placeholder: scope.startsWith("org:") ? "Search activity" : "Search",
                  className: "max-w-sm flex-1",
                  value: model.input,
                  onUpdate: (text) => AuditHistoryMessage.TypedSearch({ text }),
                }).key("search"),
            showsExtra
              ? null
              : trigger(PlainButton(h).class(buttonLook()).attr("data-slot", "button"))
                  .key("filters")
                  .attr("aria-label", count === 0 ? "Filters" : `Filters (${count})`)
                  .children(
                    Icon(h, "filter"),
                    h.span.class(extra !== undefined && "@max-md:sr-only").children("Filters"),
                    count === 0
                      ? null
                      : h.span
                          .class("text-xs text-muted-foreground tabular-nums")
                          .children(`${count}`),
                  ),
            extraLook === null
              ? null
              : Button(h, {
                  label: showsExtra ? "Back to activity" : extraLook.label,
                  onPress: AuditHistoryMessage.ToggledExtra(),
                  children: showsExtra
                    ? [Icon(h, "arrowLeft"), "Activity"]
                    : [
                        Icon(h, extraLook.icon),
                        h.span.class("@max-sm:hidden").children(extraLook.label),
                        h.span.class("@sm:hidden").children(extraLook.short),
                      ],
                }).key("extra"),
            showsExtra && extraLook !== null
              ? h.h2
                  .key("title")
                  .class("ml-1 font-heading text-base leading-6 font-semibold")
                  .children(extraLook.label)
              : null,
          ),
      ],
      children: [
        h.div.class("flex flex-col gap-2 pt-2 @4xl:flex-row @4xl:items-center @4xl:gap-4").children(
          h.div
            .class(
              "grid min-w-0 grid-cols-2 gap-2 *:only:col-span-2 @2xl:auto-cols-fr @2xl:grid-flow-col @2xl:grid-cols-none @2xl:*:only:col-span-1 @4xl:flex-1",
              (here !== null || scope === "node") &&
                (listsPeople ? "@4xl:max-w-104" : "@4xl:max-w-52"),
            )
            .children(selects),
          h.div.class("flex min-h-8 items-center justify-between gap-2").children(
            CheckField(h, {
              key: "grouped",
              label: "Group related events",
              checked: filters.grouped,
              onChange: (grouped) =>
                AuditHistoryMessage.ChangedFilters({ filters: { ...filters, grouped } }),
            }),
            Button(h, {
              variant: "ghost",
              size: "sm",
              label: "Reset filters",
              disabled: count === 0,
              onPress: AuditHistoryMessage.ChangedFilters({ filters: NO_FILTERS }),
              children: ["Reset"],
            }),
          ),
        ),
      ],
    });

    const notice = noticeOf(retainedQueryValue(queries.stuck), retainedQueryValue(queries.running));

    const feed = PagedList(h, {
      read: queries.history,
      what: "activity",
      onRetry: AuditHistoryMessage.ClickedRetry(),
      onLoadMore: AuditHistoryMessage.ClickedLoadMore(),
      children: (entries) => {
        if (entries.length === 0) {
          const filtered =
            target !== scope ||
            filters.category !== null ||
            filters.person !== null ||
            search !== "";
          return [
            EmptyState(h, {
              icon: "history",
              title: filtered ? "No matching activity" : "No activity yet",
              ...(filtered
                ? {
                    action: [
                      Button(h, {
                        size: "sm",
                        onPress: AuditHistoryMessage.ClickedClear(),
                        children: ["Clear filters"],
                      }),
                    ],
                  }
                : {}),
            }),
          ];
        }
        const list = retainedQueryValue(queries.history);
        const edge =
          list === null || list.more._tag === "End" ? null : (entries.at(-1)?.at ?? null);
        const rows = filters.grouped ? summarize(entries) : entries;
        return [
          h.div.class("p-3 @sm:p-4 phone:px-4").children(
            ActivityFeed(h, {
              // A search shows every match, so none hides in a closed group.
              items: filters.grouped && search === "" ? collapse(rows, edge) : rows,
              place: { places: named, here, search },
              now: model.now,
              opened: model.opened,
              onToggle: (ids, open) => AuditHistoryMessage.ToggledEntries({ ids, open }),
            }),
          ),
        ];
      },
    });

    return h.section
      .class("flex min-w-0 flex-col gap-3")
      .attrs({ "data-slot": "group", "aria-label": "Activity" })
      .children(
        toolbar,
        Card(h)
          .class("@container")
          .children(
            showsExtra
              ? extra === "runs" && here !== null && isUnitId(here)
                ? RunHistory(h, {
                    key: "runs",
                    props: { unitId: here },
                    fallback: (result) => LazyPending(h, result),
                  })
                : OperationsFeed(h, { key: "operations", props: { scope } })
              : h.div
                  .key("activity")
                  .class("flex flex-col")
                  .children(
                    notice === null
                      ? null
                      : PlainButton(h)
                          .class(
                            "touch-target relative flex items-center gap-2 border-b px-4 py-2 text-left text-xs focus-ring hover:bg-accent/40 pointer-coarse:min-h-11",
                          )
                          .on("click", AuditHistoryMessage.ToggledExtra())
                          .children(
                            h.span.class(notice.look).children(notice.words),
                            Icon(h, "chevronRight", "ml-auto size-4 text-muted-foreground"),
                          ),
                    h.div
                      .class(cn(pending && "pointer-events-none opacity-50"))
                      .attr("aria-busy", `${pending}`)
                      .children(feed),
                  ),
          ),
      );
  },
});

interface OperationCount {
  readonly items: ReadonlyArray<unknown>;
  readonly more: { readonly _tag: string };
}

const countText = ({ items, more }: OperationCount) =>
  `${items.length}${more._tag === "End" ? "" : "+"}`;

const noticeOf = (stuck: OperationCount | null, running: OperationCount | null) => {
  if (stuck !== null && stuck.items.length > 0)
    return {
      look: "text-warning-foreground",
      words: `${countText(stuck)} ${stuck.items.length === 1 ? "operation needs" : "operations need"} attention`,
    };
  if (running !== null && running.items.length > 0)
    return {
      look: "text-muted-foreground",
      words: `${countText(running)} ${running.items.length === 1 ? "operation" : "operations"} running`,
    };
  return null;
};

export const AuditHistoryScreen = Html.component({
  name: "AuditHistoryScreen",
  props: Schema.Struct({ scope: Runtime.Place }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
  reads: { viewport: Viewport },
  queries: { organisations: { query: ListOrganisations, args: () => ({}) } },
}).make({
  init: () => ({}),
  update: {},
  view: (h) => {
    const { scope } = h.props;
    const name = retainedQueryValue(h.queries.organisations)?.organisations.find(
      ({ id }) => scope === `org:${id}`,
    )?.name;
    return Page(h, {
      shell: h.reads.viewport.shell,
      title: "Activity",
      ...(name === undefined ? {} : { phoneMeta: [name] }),
      children: [AuditHistory(h, { key: "activity", props: { scope } })],
    });
  },
});
