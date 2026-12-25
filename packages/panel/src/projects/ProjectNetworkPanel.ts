import { type Catalog, Ids } from "@alloco/contract";
import * as Layer from "effect/Layer";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ListRecipes, ListUnits } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, decisionsOf, GetNodeIdentity, ListPorts } from "../api/sharedQueries.ts";
import { paths } from "../navigation/routes.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Group } from "../ui/Group.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { iconOf, UnitTile } from "../ui/recipeIcons.ts";
import { COLUMN_ROW, SortedTable } from "../ui/SortedTable.ts";
import { Viewport } from "../ui/Viewport.ts";
import { AddressLine, Reach } from "../unit-sections/AddressLine.ts";
import { type Address, addressesOf } from "../unit-sections/unitAddresses.ts";
import { ListDomains, UnitNetworkLive } from "../unit-sections/unitNetworkApi.ts";
import { UnitSectionRead } from "../unit-sections/UnitSectionRead.ts";
import { UnitContextLive, UnitSectionsClient } from "../unit-sections/unitSectionsApi.ts";

const ProjectNetworkMessage = UiSchema.TaggedEnum({ ClickedRetry: {} });
type H = Html.H<typeof ProjectNetworkMessage.Type>;

const CELL = "h-10 cell-inset align-middle wrap-anywhere pointer-coarse:h-11";

interface UnitAddresses {
  readonly unit: Catalog.Unit;
  readonly icon: ReturnType<typeof iconOf> | null;
  readonly addresses: ReadonlyArray<Address>;
  readonly failure: AsyncResult.Failure<unknown, unknown> | null;
}

const Unread = (h: H, { unit, failure }: UnitAddresses) =>
  failure === null
    ? null
    : ProblemBanner(h, {
        title: `Some addresses for ${unit.name} could not be loaded`,
        raised: false,
        error: failure.cause,
        retry: { onPress: ProjectNetworkMessage.ClickedRetry(), pending: failure.waiting },
      });

const AddressRows = (h: H, orgId: Ids.OrgId, row: UnitAddresses) => [
  row.failure === null
    ? null
    : h.tr
        .key(`${row.unit.id}-unread`)
        .class("border-b border-border/60")
        .children(
          h.td
            .attr("colspan", "5")
            .class("cell-inset py-2 whitespace-normal")
            .children(Unread(h, row)),
        ),
  ...row.addresses.map((address) =>
    h.tr
      .key(`${row.unit.id}-${address.kind}-${address.text}`)
      .class(COLUMN_ROW)
      .children(
        h.td.class(CELL).children(
          AddressLine(h, address, {
            key: `address-${row.unit.id}-${address.kind}-${address.text}`,
          }),
        ),
        h.td.class(CELL).children(Reach(h, address)),
        h.td.class(CELL).children(
          Link(h, paths.server(row.unit.id, "network", orgId))
            .class("touch-pad flex min-w-0 items-center gap-2 rounded focus-ring hover:underline")
            .children(
              UnitTile(h, row.unit, row.icon, "size-5 rounded [&_svg]:size-3"),
              h.span.class("min-w-0 break-words desk:truncate").children(row.unit.name),
            ),
        ),
        h.td
          .class(CELL, "text-right whitespace-nowrap tabular-nums")
          .children(address.port === null ? "" : `${address.port}`),
        h.td
          .class(CELL, "whitespace-nowrap text-muted-foreground uppercase")
          .children(address.protocol ?? ""),
      ),
  ),
];

const Endpoint = (h: H, address: Address) => {
  const mapped = address.port !== null && !address.text.endsWith(`:${address.port}`);
  return h.div
    .key(`${address.kind}-${address.text}`)
    .class(
      "flex min-h-10 flex-wrap items-center justify-between gap-x-2 gap-y-1 py-1 text-xs pointer-coarse:min-h-11",
    )
    .children(
      AddressLine(h, address, { key: "address", className: "min-w-0 flex-1 basis-32" }),
      address.kind === "domain" ? Reach(h, address) : null,
      mapped || address.protocol !== null
        ? h.span
            .class(
              "ml-auto flex items-center gap-1.5 font-mono text-2xs text-muted-foreground uppercase tabular-nums",
            )
            .children(
              mapped ? Icon(h, "arrowRight", "size-3") : null,
              mapped ? h.span.class("sr-only").children("Container port") : null,
              mapped ? `${address.port}` : null,
              h.span(address.protocol),
            )
        : null,
    );
};

const PhoneRow = (h: H, orgId: Ids.OrgId, row: UnitAddresses) =>
  h.li
    .key(row.unit.id)
    .class("px-4 pt-1.5 pb-2")
    .children(
      Link(h, paths.server(row.unit.id, "network", orgId))
        .class(
          "flex min-h-11 items-center gap-2.5 text-sm font-semibold focus-ring-inset hover:text-foreground active:bg-accent",
        )
        .children(
          UnitTile(h, row.unit, row.icon, "size-7 rounded-lg [&_svg]:size-4"),
          h.span.class("min-w-0 flex-1 truncate").children(row.unit.name),
          Icon(h, "chevronRight", "text-muted-foreground"),
        ),
      Unread(h, row),
      h.div
        .class("divide-y divide-border/50")
        .children(row.addresses.map((address) => Endpoint(h, address))),
    );

const ProjectNetworkPanelNoDeps = Html.component({
  name: "ProjectNetworkPanel",
  props: Schema.Struct({ projectId: Ids.ProjectId, orgId: Ids.OrgId }),
  model: Schema.Struct({}),
  message: ProjectNetworkMessage,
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
    rights: {
      query: CheckAccess,
      args: ({ queries }) => {
        const units = retainedQueryValue(queries.units)?.units ?? [];
        return units.length === 0
          ? undefined
          : {
              checks: units.map(({ id }) => ({
                action: "network.read" as const,
                targets: { scope: `unit:${id}` as const },
              })),
            };
      },
    },
    ports: {
      queryMany: ListPorts,
      args: ({ queries }) => {
        const decisions = decisionsOf(queries.rights);
        return (retainedQueryValue(queries.units)?.units ?? [])
          .filter((_, index) => decisions?.[index]?.status === "allow")
          .map(({ id }) => ({ params: { unitId: id } }));
      },
    },
    domains: {
      queryMany: ListDomains,
      args: ({ queries }) => {
        const decisions = decisionsOf(queries.rights);
        return (retainedQueryValue(queries.units)?.units ?? [])
          .filter((_, index) => decisions?.[index]?.status === "allow")
          .map(({ id }) => ({ params: { unitId: id } }));
      },
    },
  },
}).make({
  init: () => ({}),
  update: { ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)) },
  view: (h) => {
    const { queries } = h;
    const { orgId } = h.props;
    const recipes = new Map(
      retainedQueryValue(queries.recipes)?.recipes.map((recipe) => [recipe.id, recipe]),
    );
    const nodeAddresses = retainedQueryValue(queries.node)?.node.addresses ?? [];
    const rowOf = (unit: Catalog.Unit): UnitAddresses => {
      const ports = queries.ports.find(({ args }) => args.params.unitId === unit.id)?.result;
      const domains = queries.domains.find(({ args }) => args.params.unitId === unit.id)?.result;
      const recipe = unit.recipeId === null ? undefined : recipes.get(unit.recipeId);
      return {
        unit,
        icon: recipe === undefined ? null : iconOf(recipe),
        addresses: addressesOf({
          unit,
          ports: ports === undefined ? [] : (retainedQueryValue(ports)?.ports ?? []),
          domains: domains === undefined ? [] : (retainedQueryValue(domains)?.domains ?? []),
          nodeAddresses,
        }),
        failure: ports?._tag === "Failure" ? ports : domains?._tag === "Failure" ? domains : null,
      };
    };
    return Group(h, {
      id: h.id("addresses"),
      icon: "globe",
      title: "Addresses",
      children: UnitSectionRead(h, queries.units, {
        what: "the servers",
        onRetry: ProjectNetworkMessage.ClickedRetry(),
        children: ({ units }) => [
          units.length === 0
            ? EmptyState(h, { icon: "globe", title: "No addresses" })
            : h.reads.viewport.shell === "phone"
              ? h.ul
                  .class("divide-y divide-border/60")
                  .attr("aria-label", "Addresses")
                  .children(units.map((unit) => PhoneRow(h, orgId, rowOf(unit))))
              : SortedTable(h, {
                  label: "Addresses",
                  layout: "columns",
                  columns: [
                    { id: "address", label: "Address" },
                    { id: "access", label: "Access" },
                    { id: "server", label: "Server" },
                    { id: "port", label: "Port", end: true },
                    { id: "protocol", label: "Protocol" },
                  ],
                  rows: units.flatMap((unit) => AddressRows(h, orgId, rowOf(unit))),
                }),
        ],
      }),
    });
  },
});

export const ProjectNetworkPanel = ProjectNetworkPanelNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(UnitContextLive, UnitNetworkLive).pipe(Layer.provide(UnitSectionsClient.layer)),
  ),
);
