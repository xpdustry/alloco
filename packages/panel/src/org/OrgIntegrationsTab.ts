import { Access, Gateway, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { bothOf, type Gate, gateOf } from "../api/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, ListIntegrations } from "../api/sharedQueries.ts";
import { PlainButton } from "../ui/Button.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";
import { makeConfirmAction } from "../ui/makeConfirmAction.ts";
import { ReadState } from "../ui/ReadState.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { RowMenu } from "../ui/RowMenu.ts";
import { TitledGroup } from "../ui/TitledGroup.ts";
import { BrandIcon, brandTitle } from "./BrandIcon.ts";
import { DiscordStatus } from "./DiscordStatus.ts";
import {
  brandOf,
  INTEGRATION_COPY,
  INTEGRATION_PROVIDERS,
  providerState,
} from "./integrationCopy.ts";
import { IntegrationDialog, IntegrationRequest } from "./IntegrationDialog.ts";
import { DeleteIntegration } from "./orgCommands.ts";
import { ProviderButton } from "./ProviderButton.ts";

const Asking = UiSchema.TaggedEnum({
  Create: { kind: Gateway.IntegrationKind },
  Edit: { id: Ids.IntegrationId },
  Remove: { id: Ids.IntegrationId },
});

const OrgIntegrationsMessage = UiSchema.TaggedEnum({
  Asked: { about: Asking },
  Closed: {},
});
const Message = OrgIntegrationsMessage;
type Message = typeof Message.Type;

const { definition: RemoveIntegrationConfirm } = makeConfirmAction({
  name: "RemoveIntegrationConfirm",
  target: Schema.Struct({ orgId: Ids.OrgId, integration: Gateway.Integration }),
  describe: ({ integration }, { problem }) => {
    const copy = INTEGRATION_COPY[integration.kind];
    return {
      title: `Remove ${integration.name}?`,
      description: [copy.removed, problem?.code === "integration_in_use" ? copy.inUse : undefined]
        .filter((each) => each !== undefined)
        .join(" "),
      confirmLabel: "Remove",
    };
  },
  run: ({ orgId, integration }) =>
    DeleteIntegration.make({ params: { orgId, integrationId: integration.id } }),
  done: "Integration removed",
});

const writeCheck = (orgId: Ids.OrgId): Access.Check => ({
  action: "integration.write",
  targets: { org: orgId },
});

const readAllCheck = (orgId: Ids.OrgId): Access.Check => ({
  action: "config.read",
  targets: { scope: Access.orgScope(orgId) },
});

const KindMark = (h: Html.H<Message>, { id, kind, address }: Gateway.Integration) => {
  const provider = INTEGRATION_PROVIDERS.find((each) => each.kind === kind);
  const brand = brandOf(kind, address);
  const name = provider?.name ?? kind;
  const label = brand === null || brand === kind ? name : `${name}, ${brandTitle(brand)}`;
  return InfoPopover(h, {
    key: `mark:${id}`,
    props: { align: "start" },
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({ element: PlainButton(h), openOnHover: true, delay: 500 })
          .class(
            "touch-target relative grid size-9 shrink-0 place-items-center rounded-lg bg-muted/50 text-muted-foreground focus-ring [&_svg]:size-4.5",
          )
          .attrs({ "aria-label": label })
          .children(brand === null ? Icon(h, provider?.icon ?? "plug") : BrandIcon(h, brand)),
        popover
          .portal(h.div)
          ?.children(
            popover
              .positioner(h.div.class(INFO_POSITIONER))
              .children(popover.popup(h.div.class(INFO_POPUP.note)).children(label)),
          ) ?? null,
      ),
  });
};

const IntegrationRow = (
  h: Html.H<Message>,
  integration: Gateway.Integration,
  gates: { readonly write: Gate; readonly discord: Gate },
) => {
  const { id, name, kind, address, accessKeyId, username, hasCredential, discord, updatedAt } =
    integration;
  const copy = INTEGRATION_COPY[kind];
  const edit = Message.Asked({ about: Asking.Edit({ id }) });
  const Fact = (label: string | null, what: string, text: string) =>
    h.span
      .key(what)
      .class("inline-flex max-w-full min-w-0 items-start gap-1 text-xs")
      .children(label, CopyValue(h, { key: `${id}:${what}`, props: { text, what, long: "wrap" } }));
  return h.li
    .key(id)
    .class(
      "flex items-center gap-3 px-4 py-3",
      (!hasCredential || discord?.stopped === true) && "bg-warning/6",
    )
    .children(
      KindMark(h, integration),
      h.div.class("min-w-0 flex-1").children(
        h.p.class("text-sm font-medium wrap-anywhere").children(name),
        h.div
          .class("flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground")
          .children(
            kind === "discord"
              ? Fact("Webhook", "Webhook ID", address)
              : Fact(null, "Integration address", address),
            accessKeyId === null ? null : Fact("Key", "Access key ID", accessKeyId),
            username === null ? null : Fact("User", "Username", username),
            h.span
              .class("inline-flex gap-1 desk:hidden")
              .children(
                "Updated",
                RelativeTime(h, { key: `phone:${id}`, props: { at: updatedAt } }),
              ),
          ),
        hasCredential
          ? null
          : h.div.class("mt-2 flex flex-wrap items-center gap-x-3 gap-y-2").children(
              h.p
                .class("flex items-center gap-1.5 text-sm text-warning-foreground")
                .children(Icon(h, "alert"), copy.missing),
              GatedButton(h, {
                key: `secret:${id}`,
                props: {
                  label: copy.addSecret,
                  size: "sm",
                  gate: kind === "discord" ? gates.discord : gates.write,
                },
                onEmit: { Pressed: () => edit },
              }),
            ),
        discord === null || !hasCredential
          ? null
          : DiscordStatus(h, {
              key: `discord:${id}`,
              props: {
                orgId: integration.organisationId,
                integrationId: id,
                discord,
                gate: gates.write,
                replaceGate: gates.discord,
              },
              onEmit: { ClickedReplace: () => edit },
            }),
      ),
      h.span.class("flex shrink-0 items-center gap-2").children(
        h.span
          .class("hidden gap-1 text-xs text-muted-foreground desk:inline-flex")
          .children("Updated", RelativeTime(h, { key: `desk:${id}`, props: { at: updatedAt } })),
        RowMenu(h, {
          key: `menu:${id}`,
          label: `Actions for ${name}`,
          entries: [
            { value: "edit", label: "Edit", icon: "edit", disabled: !gates.write.allowed },
            {
              value: "remove",
              label: "Remove",
              icon: "trash",
              danger: true,
              disabled: !gates.write.allowed,
            },
          ],
          onPick: (value) =>
            value === "edit" ? edit : Message.Asked({ about: Asking.Remove({ id }) }),
        }),
      ),
    );
};

export const OrgIntegrationsTab = Html.component({
  name: "OrgIntegrationsTab",
  props: Schema.Struct({ orgId: Ids.OrgId }),
  model: Schema.Struct({
    asking: Schema.NullOr(Asking),
  }),
  message: Message,
  queries: {
    integrations: {
      query: ListIntegrations,
      args: ({ props: { orgId } }) => ({ params: { orgId } }),
    },
    gates: {
      query: CheckAccess,
      args: ({ props: { orgId } }) => ({ checks: [writeCheck(orgId), readAllCheck(orgId)] }),
    },
  },
}).make({
  init: () => ({ asking: null }),
  update: {
    Asked: ($, { about }) => $.set({ asking: about }),
    Closed: ($) => $.set({ asking: null }),
  },
  view: (h, { asking }) => {
    const { orgId } = h.props;
    const { integrations: read, gates } = h.queries;
    const list = retainedQueryValue(read)?.integrations ?? null;
    const write = gateOf(gates, writeCheck(orgId));
    const discord = bothOf(write, gateOf(gates, readAllCheck(orgId)));
    const find = (id: Ids.IntegrationId) => list?.find((each) => each.id === id) ?? null;
    const editing = asking?._tag === "Edit" ? find(asking.id) : null;
    const leaving = asking?._tag === "Remove" ? find(asking.id) : null;
    return h.div.class("contents").children(
      TitledGroup(h, {
        id: h.id("add"),
        icon: "plus",
        title: "Add integration",
        children: [
          h.div.class("@container px-4 py-3").children(
            h.div.class("grid grid-cols-2 items-center gap-2 @2xl:flex @2xl:flex-wrap").children(
              INTEGRATION_PROVIDERS.map((provider) =>
                ProviderButton(h, {
                  key: provider.kind,
                  kind: provider.kind,
                  gate: provider.kind === "discord" ? discord : write,
                  state: list === null ? null : providerState(provider, list),
                  onPress: Message.Asked({ about: Asking.Create({ kind: provider.kind }) }),
                }),
              ),
            ),
          ),
        ],
      }),
      TitledGroup(h, {
        id: h.id("connected"),
        icon: "plug",
        title: "Connected",
        count: list === null || list.length === 0 ? undefined : `${list.length}`,
        children: [
          h.div.class("contents").children(
            ReadState(h, {
              result: read,
              what: "the integrations",
              className: "p-4",
              children: ({ integrations }) => [
                integrations.length === 0
                  ? h.p
                      .class("px-4 py-4 text-sm text-muted-foreground")
                      .children("No integrations connected.")
                  : h.ul
                      .class("divide-y divide-border/60")
                      .attr("aria-label", "Integrations")
                      .children(
                        integrations.map((each) => IntegrationRow(h, each, { write, discord })),
                      ),
              ],
            }),
          ),
        ],
      }),
      IntegrationDialog(h, {
        key: "dialog",
        props: {
          orgId,
          gate: write,
          discordGate: discord,
          request:
            asking?._tag === "Create"
              ? IntegrationRequest.Create({ kind: asking.kind })
              : editing === null
                ? null
                : IntegrationRequest.Edit({ integration: editing }),
        },
        onEmit: { Closed: () => Message.Closed() },
      }),
      RemoveIntegrationConfirm(h, {
        key: "remove",
        props: { target: leaving === null ? null : { orgId, integration: leaving } },
        onEmit: { Closed: () => Message.Closed() },
      }),
    );
  },
});
