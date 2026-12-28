import { type Access, Catalog, type Gateway, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as MutableRef from "effect/MutableRef";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Component, Mount, type Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { LatestReadings } from "../api/LiveReadings.ts";
import { ListRecipes, ListUnits } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, decisionsOf, GetNodeIdentity, ListPorts } from "../api/sharedQueries.ts";
import { listen } from "../browser/listen.ts";
import { KeepChoice, ReadChoice } from "../browser/localChoices.ts";
import { watchDisplayed } from "../browser/watchDisplayed.ts";
import { STATE_FILTERS, StateFilter } from "../fleet/fleetView.ts";
import { StateMenu } from "../fleet/StateMenu.ts";
import { GoTo } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { addressesOf, primaryAddress } from "../server/network/unitAddresses.ts";
import { ListDomains, UnitNetworkClient } from "../server/network/unitNetworkApi.ts";
import { type AddressRead, ServerCard, type ServerEntry } from "../server/ServerCard.ts";
import { ServerTable } from "../server/ServerTable.ts";
import { sortedBy, SortKey } from "../server/telemetry.ts";
import { viewOf } from "../server/unitView.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Card } from "../ui/Card.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { FilterField } from "../ui/FilterField.ts";
import { plural } from "../ui/format.ts";
import { GroupHead } from "../ui/Group.ts";
import { Icon } from "../ui/Icons.ts";
import { NoMatch } from "../ui/NoMatch.ts";
import { ViewPicker } from "../ui/ViewPicker.ts";
import { Viewport } from "../ui/Viewport.ts";
import { PendingBlock } from "./formFields.ts";
import { PhoneServerList } from "./PhoneServerList.ts";
import { PulseStrip } from "./UsageStrip.ts";

const TABLE_FROM = 13;

const Layout = Schema.Literals(["cards", "table"]);
type Layout = typeof Layout.Type;
const isLayout = Schema.is(Layout);

/** A sort keeps the order it found, so that rows stay put while the readings change. */
const Order = Schema.Struct({ key: SortKey, ids: Schema.Array(Ids.UnitId) });

const ProjectServersMessage = UiSchema.TaggedEnum({
  UpdatedSearch: { search: Schema.String },
  PickedState: { state: StateFilter },
  ClearedFilters: {},
  Sorted: { key: Schema.NullOr(SortKey) },
  Ranked: { order: Order },
  PickedLayout: { layout: Layout },
  ReadLayout: { value: Schema.NullOr(Schema.String) },
  /** A narrow list hides the picker and shows cards. */
  MeasuredPicker: { displayed: Schema.Boolean },
  PressedEnter: {},
  ClickedNewServer: {},
  ClickedRetry: {},
});
type ProjectServersMessage = typeof ProjectServersMessage.Type;

class RankServers extends Command.Service<RankServers>()("panel/RankServers", {
  args: { units: Schema.Array(Schema.toType(Catalog.Unit)), key: SortKey },
  success: Order,
  error: Schema.Never,
}) {
  static readonly layer = RankServers.toLayer(
    Effect.map(
      LatestReadings,
      (latest) =>
        ({ units, key }) =>
          Effect.sync(() => ({
            key,
            ids: sortedBy(units, MutableRef.get(latest), key).map(({ id }) => id),
          })),
    ),
  );
}

const rankBy = (units: ReadonlyArray<Catalog.Unit>, key: SortKey) =>
  RankServers.make({ units, key }).pipe(
    Command.map((order) => ProjectServersMessage.Ranked({ order })),
  );

const NewServerButton = (h: Html.H<ProjectServersMessage>) =>
  Button(h, {
    variant: "default",
    onPress: ProjectServersMessage.ClickedNewServer(),
    children: [Icon(h, "plus"), "New server"],
  });

const WatchPicker = Mount.makeStream("WatchPicker", {}, (node: HTMLElement) =>
  listen(watchDisplayed(node)).pipe(
    Stream.changes,
    Stream.map((displayed) => ProjectServersMessage.MeasuredPicker({ displayed })),
  ),
);

const NETWORK = 0;
const CONSOLE = 1;
const CHECKS_PER_SERVER = 2;

const checksOf = (units: ReadonlyArray<Catalog.Unit>): ReadonlyArray<Access.Check> =>
  units.flatMap(({ id }) => [
    { action: "network.read", targets: { scope: `unit:${id}` } } as const,
    { action: "console.read", targets: { unit: id } } as const,
  ]);

const layoutOf = (chosen: Layout | null, count: number): Layout =>
  chosen ?? (count >= TABLE_FROM ? "table" : "cards");

const readable = (queries: {
  readonly units: Query.Result<typeof ListUnits>;
  readonly access: Query.Result<typeof CheckAccess>;
}): ReadonlyArray<Ids.UnitId> => {
  const decisions = decisionsOf(queries.access);
  return (retainedQueryValue(queries.units)?.units ?? []).flatMap(({ id }, index) =>
    decisions?.[index * CHECKS_PER_SERVER + NETWORK]?.status === "allow" ? [id] : [],
  );
};

const stateOf = (read: AsyncResult.AsyncResult<unknown, unknown> | undefined) => {
  if (read === undefined || AsyncResult.isInitial(read)) return "loading";
  return AsyncResult.isFailure(read) && retainedQueryValue(read) === null ? "failed" : "read";
};

const narrow = (
  units: ReadonlyArray<Catalog.Unit>,
  { search, state }: { readonly search: string; readonly state: StateFilter },
) => {
  const needle = search.trim().toLowerCase();
  return units.filter(
    (unit) =>
      STATE_FILTERS[state].matches(unit) &&
      [unit.name, viewOf(unit).label].some((text) => text.toLowerCase().includes(needle)),
  );
};

/** A server that came after the sort goes last. */
const inOrder = (units: ReadonlyArray<Catalog.Unit>, ids: ReadonlyArray<Ids.UnitId>) => {
  const rank = new Map(ids.map((id, index) => [id, index]));
  return units.toSorted((a, b) => (rank.get(a.id) ?? ids.length) - (rank.get(b.id) ?? ids.length));
};

const choiceOf = (projectId: Ids.ProjectId) => `alloco_server_view_${projectId}`;

type H = Html.H<ProjectServersMessage>;

const ServersFailed = (
  h: H,
  { cause, waiting }: { readonly cause: unknown; readonly waiting: boolean },
  known: boolean,
) =>
  h.div.key("problem").children(
    ProblemBanner(h, {
      title: known ? "Could not refresh servers" : "Could not load servers",
      raised: false,
      error: cause,
      retry: { onPress: ProjectServersMessage.ClickedRetry(), pending: waiting },
    }),
  );

const NoServers = (
  h: H,
  problem: ReturnType<typeof ServersFailed> | null,
  known: boolean,
  { projectName, mayCreate }: { readonly projectName: string; readonly mayCreate: boolean },
) =>
  h.section
    .class("flex min-w-0 flex-col gap-6")
    .attr("aria-label", "Servers")
    .children(
      problem,
      known
        ? EmptyState(h, {
            icon: "plus",
            title: `No servers in ${projectName}`,
            className: "px-4 py-10",
            action: mayCreate ? [NewServerButton(h)] : [],
          })
        : null,
      known || problem !== null ? null : PendingBlock(h, "Loading servers"),
    );

type PerUnit<A> = ReadonlyArray<{
  readonly args: { readonly params: { readonly unitId: Ids.UnitId } };
  readonly result: AsyncResult.AsyncResult<A, unknown>;
}>;

const networksOf = ({
  ports,
  domains,
  node,
}: {
  readonly ports: PerUnit<{ readonly ports: ReadonlyArray<Catalog.UnitPort> }>;
  readonly domains: PerUnit<{ readonly domains: ReadonlyArray<Gateway.Domain> }>;
  readonly node: AsyncResult.AsyncResult<
    { readonly node: { readonly addresses: ReadonlyArray<string> } },
    unknown
  >;
}) => {
  const portsAt = new Map(ports.map(({ args, result }) => [args.params.unitId, result]));
  const domainsAt = new Map(domains.map(({ args, result }) => [args.params.unitId, result]));
  return (unit: Catalog.Unit, listed: boolean): AddressRead => {
    const ownPorts = listed ? portsAt.get(unit.id) : undefined;
    const ownDomains = listed ? domainsAt.get(unit.id) : undefined;
    const reads = listed ? [stateOf(ownPorts), stateOf(ownDomains), stateOf(node)] : [];
    if (reads.includes("failed")) return { state: "failed" };
    if (reads.includes("loading")) return { state: "loading" };
    return {
      state: "read",
      listed,
      addresses: addressesOf({
        unit,
        ports: ownPorts === undefined ? [] : (retainedQueryValue(ownPorts)?.ports ?? []),
        domains: ownDomains === undefined ? [] : (retainedQueryValue(ownDomains)?.domains ?? []),
        nodeAddresses: retainedQueryValue(node)?.node.addresses ?? [],
      }),
    };
  };
};

const ProjectServersTabNoDeps = Html.component({
  name: "ProjectServersTab",
  props: Schema.Struct({
    projectId: Ids.ProjectId,
    projectName: Schema.String,
    orgId: Ids.OrgId,
    mayCreate: Schema.Boolean,
  }),
  model: Schema.Struct({
    search: Schema.String,
    state: StateFilter,
    order: Schema.NullOr(Order),
    layout: Schema.NullOr(Layout),
    pickerShown: Schema.Boolean,
  }),
  message: ProjectServersMessage,
  reads: { viewport: Viewport },
  queries: {
    units: {
      query: ListUnits,
      args: ({ props }) => ({ params: { projectId: props.projectId } }),
    },
    recipes: {
      query: ListRecipes,
      args: ({ props }) => ({ query: { organisationId: props.orgId } }),
    },
    node: { query: GetNodeIdentity, args: () => ({}) },
    access: {
      query: CheckAccess,
      args: ({ queries }) => {
        const units = retainedQueryValue(queries.units)?.units ?? [];
        return units.length === 0 ? undefined : { checks: checksOf(units) };
      },
    },
    ports: {
      queryMany: ListPorts,
      args: ({ queries }) => readable(queries).map((unitId) => ({ params: { unitId } })),
    },
    domains: {
      queryMany: ListDomains,
      args: ({ queries }) => readable(queries).map((unitId) => ({ params: { unitId } })),
    },
  },
}).make({
  init: ($) =>
    $.set({ search: "", state: "all", order: null, layout: null, pickerShown: true }).run(
      ReadChoice.make({ key: choiceOf($.props.projectId) }).pipe(
        Command.map((value) => ProjectServersMessage.ReadLayout({ value })),
      ),
    ),
  update: ($, message) => {
    const units = retainedQueryValue($.queries.units)?.units ?? [];
    const rank = (key: SortKey | null) =>
      key === null ? $.evolve({ order: null }) : $.run(rankBy(units, key));
    return ProjectServersMessage.match(message, {
      UpdatedSearch: ({ search }) =>
        $.model.order === null
          ? $.evolve({ search })
          : $.evolve({ search }).run(rankBy(units, $.model.order.key)),
      PickedState: ({ state }) =>
        $.model.order === null
          ? $.evolve({ state })
          : $.evolve({ state }).run(rankBy(units, $.model.order.key)),
      ClearedFilters: () =>
        $.model.order === null
          ? $.evolve({ search: "", state: "all" })
          : $.evolve({ search: "", state: "all" }).run(rankBy(units, $.model.order.key)),
      Sorted: ({ key }) => rank(key),
      Ranked: ({ order }) => $.evolve({ order }),
      PickedLayout: ({ layout }) =>
        $.evolve({ layout }).run(
          KeepChoice.make({ key: choiceOf($.props.projectId), value: layout }).pipe(Command.asNoop),
        ),
      ReadLayout: ({ value }) => (isLayout(value) ? $.evolve({ layout: value }) : $.model),
      MeasuredPicker: ({ displayed }) => $.evolve({ pickerShown: displayed }),
      PressedEnter: () => {
        const [first] = narrow(units, $.model);
        return $.model.search.trim() === "" || first === undefined
          ? $.model
          : $.run(
              GoTo.make({ to: paths.server(first.id, "overview", $.props.orgId) }).pipe(
                Command.asNoop,
              ),
            );
      },
      ClickedNewServer: () =>
        $.run(
          GoTo.make({
            to: paths.newServer($.props.projectId, undefined, $.props.orgId),
          }).pipe(Command.asNoop),
        ),
      ClickedRetry: () => $.run(RetryReads.make().pipe(Command.asNoop)),
    });
  },
  view: (h, model) => {
    const { orgId } = h.props;
    const phone = h.reads.viewport.shell === "phone";
    const read = h.queries.units;
    const units = retainedQueryValue(read)?.units ?? null;
    const retry = ProjectServersMessage.ClickedRetry();
    const problem = AsyncResult.isFailure(read) ? ServersFailed(h, read, units !== null) : null;
    if (units === null || units.length === 0) return NoServers(h, problem, units !== null, h.props);
    const recipes = new Map(
      retainedQueryValue(h.queries.recipes)?.recipes.map((recipe) => [recipe.id, recipe]),
    );
    const decisions = decisionsOf(h.queries.access);
    const refused = AsyncResult.isFailure(h.queries.access) && decisions === undefined;
    const networks = networksOf(h.queries);
    const addressOf = (unit: Catalog.Unit, index: number): AddressRead => {
      if (refused) return { state: "failed" };
      const decision = decisions?.[index * CHECKS_PER_SERVER + NETWORK];
      return decision === undefined
        ? { state: "loading" }
        : networks(unit, decision.status === "allow");
    };
    const consoleOf = (index: number): ServerEntry["console"] => {
      if (refused) return "shown";
      const decision = decisions?.[index * CHECKS_PER_SERVER + CONSOLE];
      if (decision === undefined) return "checking";
      return decision.status === "allow" ? "shown" : "denied";
    };
    const entries = new Map(
      units.map((unit, index): readonly [Ids.UnitId, ServerEntry] => [
        unit.id,
        {
          unit,
          recipe: unit.recipeId === null ? undefined : recipes.get(unit.recipeId),
          address: addressOf(unit, index),
          console: consoleOf(index),
        },
      ]),
    );
    const { search, state, order } = model;
    const firstAddress = ({ id }: Catalog.Unit) => {
      const address = entries.get(id)?.address;
      return address?.state === "read" ? primaryAddress(address.addresses)?.text : undefined;
    };
    const ranked =
      order?.key === "address"
        ? sortedBy(units, new Map(), "address", firstAddress)
        : order === null
          ? units
          : inOrder(units, order.ids);
    const shown = narrow(ranked, model).flatMap(({ id }) => entries.get(id) ?? []);
    const sort = order?.key ?? null;
    const onSort = (key: SortKey | null) => ProjectServersMessage.Sorted({ key });
    const attention = units.filter(STATE_FILTERS.attention.matches).length;
    const filtering = state === "attention";
    const layout = layoutOf(model.layout, units.length);
    const list = () => {
      if (shown.length === 0)
        return Card(h)
          .key("none")
          .children(
            NoMatch(h, {
              title:
                state !== "all" && !units.some(STATE_FILTERS[state].matches)
                  ? STATE_FILTERS[state].none
                  : "No matching servers",
              ...(search.trim() === ""
                ? {}
                : {
                    description: `No servers match “${search.trim()}”${state === "all" ? "" : ` under ${STATE_FILTERS[state].label}`}.`,
                  }),
              clear: state !== "all" && search.trim() !== "" ? "Clear filters" : "Clear filter",
              onClear: ProjectServersMessage.ClearedFilters(),
            }),
          );
      if (phone) return PhoneServerList(h, { entries: shown, orgId });
      if (layout === "table" && model.pickerShown)
        return ServerTable(h, { entries: shown, orgId, sort, onSort, onRetry: retry });
      return h.div
        .key("cards")
        .class(
          "grid gap-3 @min-[37rem]:grid-cols-2 @min-[58rem]:grid-cols-3 @min-[82rem]:grid-cols-4",
        )
        .children(shown.map((entry) => ServerCard(h, { entry, orgId, onRetry: retry })));
    };
    return h.section
      .class("@container flex min-w-0 flex-col gap-4 pointer-coarse:gap-3.5")
      .attr("aria-label", "Servers")
      .children(
        problem,
        PulseStrip(h, {
          key: "pulse",
          props: { units, sort },
          onEmit: { Sorted: ({ key }) => onSort(key) },
        }),
        h.div
          .key("list")
          .class("@container/group flex min-w-0 flex-col gap-3")
          .children(
            GroupHead(h, {
              id: h.id("servers"),
              icon: "server",
              title: "Servers",
              focusable: true,
              count: { shown: shown.length, total: units.length },
              toolbar: [
                FilterField(h, {
                  label: "Filter by name or status",
                  placeholder: "Name or status",
                  value: search,
                  onUpdate: (next) => ProjectServersMessage.UpdatedSearch({ search: next }),
                  onEnter: ProjectServersMessage.PressedEnter(),
                }),
                StateMenu(h, {
                  state,
                  onPick: (next) => ProjectServersMessage.PickedState({ state: next }),
                }),
                phone
                  ? null
                  : ViewPicker(h, {
                      label: "Server view",
                      views: Layout.literals,
                      value: layout,
                      onPick: (next) => ProjectServersMessage.PickedLayout({ layout: next }),
                      className: "hidden desk:@xl:flex",
                    }).onMount(WatchPicker()),
              ],
              ...(attention > 0
                ? {
                    actions: [
                      Button(h, {
                        variant: "ghost",
                        className: "gap-1 px-2 text-warning-foreground aria-pressed:bg-warning/15",
                        label: `Needs attention, ${plural(attention, "server")}`,
                        pressed: filtering,
                        onPress: ProjectServersMessage.PickedState({
                          state: filtering ? "all" : "attention",
                        }),
                        children: [Icon(h, "alert"), `${attention}`],
                      }),
                    ],
                  }
                : {}),
            }),
            h.span
              .class("sr-only")
              .attr("role", "status")
              .children(shown.length > 0 ? plural(shown.length, "server") : ""),
            list(),
          ),
      );
  },
});

export const ProjectServersTab = ProjectServersTabNoDeps.pipe(
  Component.provide([
    GoTo.layer,
    RankServers.layer,
    ListPorts.layerLive,
    ListDomains.layer.pipe(Layer.provide(UnitNetworkClient.layer)),
  ]),
);
