import { Catalog } from "@alloco/contract";
import * as Layer from "effect/Layer";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { Gate } from "../account/shared/accessGates.ts";
import { ListRecipes } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetNodeIdentity, ListPorts } from "../api/sharedQueries.ts";
import { PlainButton } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";
import { AddressLine } from "../unit-sections/AddressLine.ts";
import {
  type Address,
  addressesOf,
  addressStatus,
  primaryAddress,
} from "../unit-sections/unitAddresses.ts";
import { ListDomains, UnitNetworkClient } from "../unit-sections/unitNetworkApi.ts";
import { RunsWhat } from "./ServerCard.ts";

const SubtitleMessage = UiSchema.TaggedEnum({ ClickedRetry: {} });
type H = Html.H<typeof SubtitleMessage.Type>;

const AddressesMenu = (
  h: H,
  addresses: ReadonlyArray<Address>,
  failure: { readonly cause: unknown; readonly waiting: boolean } | null,
) =>
  InfoPopover(h, {
    key: "all",
    props: { align: "start" },
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({
            element: PlainButton(h).class(
              "touch-target relative h-5 shrink-0 rounded-md border px-1.5 text-xs leading-none focus-ring hover:bg-muted pointer-coarse:ml-1",
            ),
          })
          .attr("aria-label", "All addresses")
          .children(failure === null ? `+${addresses.length - 1}` : "Addresses"),
        popover.portal(h.div)?.children(
          popover.positioner(h.div.class(INFO_POSITIONER)).children(
            popover.popup(h.div.class(INFO_POPUP.panel, "p-0")).children(
              popover
                .title(h.h2.class("border-b px-3 py-2 text-sm font-medium"))
                .children("Addresses"),
              failure === null
                ? null
                : h.div.class("m-2").children(
                    ProblemBanner(h, {
                      title: "Some addresses could not be loaded",
                      error: failure.cause,
                      retry: { onPress: SubtitleMessage.ClickedRetry(), pending: failure.waiting },
                    }),
                  ),
              h.ul.class("divide-y overflow-y-auto").children(
                addresses.map((address) => {
                  const status = addressStatus(address);
                  return h.li
                    .key(`${address.kind}:${address.text}`)
                    .class("flex flex-col px-3 py-2")
                    .children(
                      AddressLine(h, address, { key: `${address.kind}:${address.text}` }),
                      status === null
                        ? null
                        : h.span
                            .class(
                              "hidden pl-5 text-xs text-muted-foreground [@media(hover:none)]:block",
                            )
                            .attr("data-touch-status", "")
                            .children(status),
                    );
                }),
              ),
            ),
          ),
        ),
      ),
  });

const MainAddress = (
  h: H,
  addresses: ReadonlyArray<Address>,
  failure: { readonly cause: unknown; readonly waiting: boolean } | null,
) => {
  const address = primaryAddress(addresses);
  if (address === undefined && failure === null) return null;
  return h.div
    .key("address")
    .class("flex max-w-full min-w-0 shrink items-center gap-2")
    .children(
      address === undefined ? null : AddressLine(h, address, { key: address.text }),
      address?.certificate === "failed"
        ? h.span.class("shrink-0 text-destructive-foreground").children("TLS failed")
        : null,
      addresses.length <= 1 && failure === null ? null : AddressesMenu(h, addresses, failure),
    );
};

/** Where a server is reached and what it runs, under its name. */
export const ServerSubtitle = Html.component({
  name: "ServerSubtitle",
  props: Schema.Struct({ unit: Catalog.Unit, network: Gate.fields.state }),
  model: Schema.Struct({}),
  message: SubtitleMessage,
  queries: {
    ports: {
      query: ListPorts,
      args: ({ props }) =>
        props.network === "allowed" ? { params: { unitId: props.unit.id } } : undefined,
    },
    domains: {
      query: ListDomains,
      args: ({ props }) =>
        props.network === "allowed" ? { params: { unitId: props.unit.id } } : undefined,
    },
    node: { query: GetNodeIdentity, args: () => ({}) },
    recipes: {
      query: ListRecipes,
      args: ({ props }) => (props.unit.recipeId === null ? undefined : { query: {} }),
    },
  },
})
  .make({
    init: () => ({}),
    update: { ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)) },
    view: (h) => {
      const { unit, network } = h.props;
      const readsNetwork = network === "allowed";
      const { ports, domains, node, recipes } = h.queries;
      const reads: ReadonlyArray<AsyncResult.AsyncResult<unknown, unknown>> = readsNetwork
        ? [ports, domains, node]
        : [];
      const loading = network === "checking" || reads.some(AsyncResult.isInitial);
      const failure = reads.find(AsyncResult.isFailure) ?? null;
      const addresses = addressesOf({
        unit,
        ports: readsNetwork ? (retainedQueryValue(ports)?.ports ?? []) : [],
        domains: readsNetwork ? (retainedQueryValue(domains)?.domains ?? []) : [],
        nodeAddresses: retainedQueryValue(node)?.node.addresses ?? [],
      });
      const address = primaryAddress(addresses);
      return h.div.class("flex min-w-0 flex-1 items-center gap-3 text-xs").children(
        loading
          ? h.span.key("loading").class("h-4 w-32 rounded-sm bg-muted").attr("aria-hidden", "true")
          : MainAddress(h, addresses, failure),
        h.div
          .key("runs")
          .class(
            cn(
              "flex min-w-0 flex-1 gap-2 overflow-hidden",
              // The image card repeats it, for people who may read the settings.
              (loading || address !== undefined) && unit.config !== null && "max-sm:hidden",
            ),
          )
          .children(
            RunsWhat(h, {
              unit,
              recipe: retainedQueryValue(recipes)?.recipes.find(({ id }) => id === unit.recipeId),
            }),
          ),
      );
    },
  })
  .pipe(
    Component.provide([
      ListPorts.layerLive,
      ListDomains.layerLive.pipe(Layer.provide(UnitNetworkClient.layer)),
    ]),
  );
