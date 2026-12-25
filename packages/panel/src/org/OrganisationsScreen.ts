import { Access, Ids } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { gateOf } from "../account/shared/accessGates.ts";
import { AccountOrgNodeClient } from "../account/shared/accountOrgNodeApi.ts";
import { BUDGET_FIELDS, budgetText } from "../account/shared/budgetDraft.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { ListOrganisations } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, GetOrganisationUsage } from "../api/sharedQueries.ts";
import { paths } from "../navigation/routes.ts";
import { Badge } from "../ui/Badge.ts";
import { Button } from "../ui/Button.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { OrganisationMark } from "../ui/OrganisationMark.ts";
import { Page } from "../ui/Page.ts";
import { Viewport } from "../ui/Viewport.ts";
import { NewOrganisationDialog } from "./NewOrganisationDialog.ts";
import { CreateOrganisation } from "./orgCommands.ts";

const OrganisationsMessage = UiSchema.TaggedEnum({
  ToggledAdding: { open: Schema.Boolean },
  Created: { orgId: Ids.OrgId },
  ClickedRetry: {},
});
const Message = OrganisationsMessage;
type Message = typeof Message.Type;

const CREATE: Access.Check = { action: "org.create", targets: {} };

const usageCheck = (orgId: Ids.OrgId): Access.Check => ({
  action: "config.read",
  targets: { scope: Access.orgScope(orgId) },
});

type Held = Readonly<Record<(typeof BUDGET_FIELDS)[number]["key"], number>>;

const meterTone = (share: number) => {
  if (share >= 0.95) return "bg-destructive";
  return share >= 0.8 ? "bg-warning" : "bg-foreground/60";
};

const ResourceMeter = (
  h: Html.H<Message>,
  options: {
    readonly organisation: Access.Organisation;
    readonly field: (typeof BUDGET_FIELDS)[number];
    readonly usage: Held | null;
  },
) => {
  const { organisation, field, usage } = options;
  const { key, label } = field;
  const cap = organisation.budget[key];
  const share = usage === null || cap === null || cap === 0 ? 0 : Math.min(1, usage[key] / cap);
  return h.div
    .key(key)
    .class("flex min-w-0 flex-col gap-1 text-xs")
    .children(
      h.span
        .class("flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1")
        .children(
          h.span.class("text-muted-foreground").children(label),
          usage === null
            ? h.span.class("tabular-nums").children(budgetText(organisation.budget, key))
            : h.span
                .class("tabular-nums")
                .children(
                  budgetText(usage, key),
                  h.span
                    .class("text-muted-foreground")
                    .children(
                      cap === null ? " (unlimited)" : ` of ${budgetText(organisation.budget, key)}`,
                    ),
                ),
        ),
      cap === null || usage === null
        ? h.span.class("h-1.5").attr("aria-hidden", "true")
        : h.div
            .class("h-1.5 w-full overflow-hidden rounded-full bg-muted")
            .attrs({
              role: "meter",
              "aria-label": `${organisation.name} ${label} reserved`,
              "aria-valuemin": "0",
              "aria-valuemax": `${cap}`,
              "aria-valuenow": `${usage[key]}`,
              "aria-valuetext": `${budgetText(usage, key)} of ${budgetText(organisation.budget, key)}`,
            })
            .children(
              h.div
                .class("h-full rounded-full motion-safe:transition-all", meterTone(share))
                .style({ width: `${share * 100}%` }),
            ),
    );
};

const OrganisationsScreenNoDeps = Html.component({
  name: "OrganisationsScreen",
  props: Schema.Struct({ current: Schema.NullOr(Ids.OrgId) }),
  model: Schema.Struct({ adding: Schema.Boolean, created: Schema.NullOr(Ids.OrgId) }),
  message: Message,
  reads: { viewport: Viewport },
  queries: {
    organisations: { query: ListOrganisations, args: () => ({}) },
    gates: {
      query: CheckAccess,
      args: ({ queries }) => ({
        checks: [
          CREATE,
          ...(retainedQueryValue(queries.organisations)?.organisations ?? []).map(({ id }) =>
            usageCheck(id),
          ),
        ],
      }),
    },
    usages: {
      queryMany: GetOrganisationUsage,
      args: ({ queries }) =>
        (retainedQueryValue(queries.organisations)?.organisations ?? [])
          .filter(({ id }) => gateOf(queries.gates, usageCheck(id)).allowed)
          .map(({ id }) => ({ params: { orgId: id } })),
    },
  },
}).make({
  init: () => ({ adding: false, created: null }),
  update: {
    ToggledAdding: ($, { open }) => $.evolve({ adding: open }),
    Created: ($, { orgId }) => $.set({ adding: false, created: orgId }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, { adding, created }) => {
    const { current } = h.props;
    const { organisations: read, gates, usages } = h.queries;
    const listed = retainedQueryValue(read)?.organisations ?? null;
    const Row = (organisation: Access.Organisation) => {
      const { id, name } = organisation;
      const usage = usages.find(({ args }) => args.params.orgId === id);
      const fresh = id === created;
      return h.li.key(id).children(
        Link(h, paths.home(id))
          .class(
            "flex flex-col gap-3 px-4 py-3 focus-ring-inset transition-colors hover:bg-muted/40 @4xl:flex-row @4xl:items-center @4xl:gap-6",
            fresh && "bg-primary/5 ring-1 ring-primary/30 ring-inset",
          )
          .attr("aria-current", id === current ? "page" : undefined)
          .children(
            h.span
              .class("flex min-w-0 items-center gap-3 @4xl:flex-1")
              .children(
                OrganisationMark(h, { id, name }),
                h.span.class("truncate font-medium").children(name),
                id === current ? Badge(h, { variant: "info" }).children("Current") : null,
                fresh ? Badge(h, { variant: "success" }).children("New") : null,
              ),
            h.span.class("grid gap-2 @xl:grid-cols-3 @xl:gap-4 @4xl:w-xl @4xl:shrink-0").children(
              BUDGET_FIELDS.map((field) =>
                ResourceMeter(h, {
                  organisation,
                  field,
                  usage:
                    usage === undefined
                      ? null
                      : (retainedQueryValue(usage.result)?.usage.held ?? null),
                }),
              ),
            ),
            Icon(h, "chevronRight", "hidden text-muted-foreground @4xl:block"),
          ),
      );
    };
    return Page(h, {
      shell: h.reads.viewport.shell,
      title: "Organisations",
      up: { to: paths.settings, label: "Settings" },
      children: [
        TitledGroup(h, {
          id: h.id("budgets"),
          icon: "building",
          title: "Budgets",
          count: listed === null ? undefined : `${listed.length}`,
          actions: [
            gateOf(gates, CREATE).allowed
              ? Button(h, {
                  variant: "default",
                  onPress: Message.ToggledAdding({ open: true }),
                  children: [Icon(h, "plus"), "New organisation"],
                })
              : null,
          ],
          children: [
            h.div.class("@container").children(
              ReadState(h, {
                result: read,
                what: "your organisations",
                className: "p-4",
                onRetry: Message.ClickedRetry(),
                children: ({ organisations }) => [
                  organisations.length === 0
                    ? EmptyState(h, {
                        icon: "folder",
                        title: "No organisations yet",
                        description: "Ask an organisation owner for an invite link.",
                      })
                    : h.ul
                        .class("divide-y divide-border/60")
                        .attr("aria-label", "Organisations")
                        .children(organisations.map(Row)),
                ],
              }),
            ),
          ],
        }),
        NewOrganisationDialog(h, {
          key: "new",
          props: { open: adding },
          onEmit: {
            Created: ({ orgId }) => Message.Created({ orgId }),
            Closed: () => Message.ToggledAdding({ open: false }),
          },
        }),
      ],
    });
  },
});

export const OrganisationsScreen = OrganisationsScreenNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      CheckAccess.layerLive,
      GetOrganisationUsage.layerLive,
      CreateOrganisation.layerLasting,
    ).pipe(Layer.provide(AccountOrgNodeClient.layer)),
  ),
);
