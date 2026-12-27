import { type Access, ApprovedDomains, Gateway, Ids } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, type Component, type Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { gateOf } from "../account/shared/accessGates.ts";
import { editOf, thenRefetched, UnsavedForm } from "../account/shared/settingsForm.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { ListOrganisations } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, ListIntegrations } from "../api/sharedQueries.ts";
import { Announce } from "../ui/Announcer.ts";
import { SelectRow, SwitchRow, TextRow } from "../ui/FormRows.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { FormOrder, holdUnsaved, SaveUnsaved, SettleUnsaved } from "../ui/UnsavedForms.ts";
import { SetPanelHostname } from "./nodeCommands.ts";
import { hostnameProblem, type PanelZones, panelZonesOf, usableIntegration } from "./panelZones.ts";

const NAME = "Panel address";

const NONE = "none";

const Draft = Schema.Struct({
  hostname: Schema.String,
  integration: Schema.NullOr(Ids.IntegrationId),
  originLock: Schema.Boolean,
});
type Draft = typeof Draft.Type;

const SavedPanelAddress = Schema.Struct({
  panelHostname: Gateway.GatewayStatus.fields.panelHostname,
  panelDnsIntegrationId: Gateway.GatewayStatus.fields.panelDnsIntegrationId,
  panelOriginLock: Gateway.GatewayStatus.fields.panelOriginLock,
});
type SavedPanelAddress = typeof SavedPanelAddress.Type;

const PanelHostnameMessage = UiSchema.TaggedEnum({
  Edited: { draft: Draft },
  PickedIntegration: { value: Schema.String },
  Submitted: {},
  Ordered: { order: FormOrder },
  SucceededSave: {},
  FailedSave: { problem: Problem },
});
const Message = PanelHostnameMessage;
type Message = typeof Message.Type;

const SAVE: Access.Check = { action: "node.settings.update", targets: {} };

const seed = (saved: SavedPanelAddress): Draft => ({
  hostname: saved.panelHostname ?? "",
  integration: saved.panelDnsIntegrationId,
  originLock: saved.panelOriginLock,
});

const Model = Schema.Struct({
  held: Schema.NullOr(Schema.Struct({ base: SavedPanelAddress, draft: Draft })),
  frozen: Schema.Boolean,
  problem: Schema.NullOr(Problem),
});

const typedHostname = (draft: Draft) => ApprovedDomains.normalize(draft.hostname);

const formOf = (
  saved: SavedPanelAddress,
  model: typeof Model.Type,
  queries: {
    readonly organisations: Query.Result<typeof ListOrganisations>;
    readonly integrations: Component.KeyedResults<typeof ListIntegrations>;
  },
) => {
  const edit = editOf(saved, seed, model.held);
  const { draft, base } = edit;
  const blocked = hostnameProblem(typedHostname(draft));
  const hostname = blocked === null ? typedHostname(draft) : "";
  const zones = panelZonesOf(hostname, queries.organisations, queries.integrations);
  const integration = usableIntegration(zones, draft.integration);
  const payload: Gateway.PanelHostname = Str.isEmpty(hostname)
    ? { hostname: null }
    : { hostname, dnsIntegrationId: integration, originLock: draft.originLock };
  const same =
    payload.hostname === base.panelHostname &&
    (payload.hostname === null ||
      (integration === base.panelDnsIntegrationId && draft.originLock === base.panelOriginLock));
  return {
    ...edit,
    blocked,
    hostname,
    zones,
    integration,
    payload,
    dirty: model.held !== null && (blocked !== null || !same),
  };
};

const zoneHint = (hostname: string, { choices, loading, failed }: PanelZones) => {
  if (choices.length > 0)
    return "With one, the panel's certificate is issued through Cloudflare DNS, so the panel can sit behind Cloudflare's proxy.";
  if (loading) return "Looking for Cloudflare zones that cover this hostname…";
  return failed.length > 0
    ? null
    : `No organisation's Cloudflare zone covers ${hostname}, so its certificate is issued over HTTP.`;
};

const zoneOptions = ({ choices }: PanelZones, integration: Ids.IntegrationId | null) => [
  { value: NONE, label: "None (HTTP validation)" },
  ...choices,
  ...(integration === null || choices.some(({ value }) => value === integration)
    ? []
    : [{ value: integration, label: "Current integration" }]),
];

const ZoneRows = (
  h: Html.H<Message>,
  options: Pick<ReturnType<typeof formOf>, "draft" | "hostname" | "zones" | "integration"> & {
    readonly disabled: boolean;
  },
) => {
  const { draft, hostname, zones, integration, disabled } = options;
  const { failed } = zones;
  return [
    SelectRow(h, {
      key: "integration",
      label: "Cloudflare integration",
      description: [
        zoneHint(hostname, zones),
        failed.length === 0
          ? null
          : h.span
              .class("block text-warning-foreground")
              .children(
                `Could not read the integrations of ${failed.join(", ")}: their zones are not offered.`,
              ),
      ],
      value: integration ?? NONE,
      options: zoneOptions(zones, integration),
      disabled,
      onPick: (value) => Message.PickedIntegration({ value }),
    }),
    SwitchRow(h, {
      key: "origin-lock",
      label: "Only allow traffic from Cloudflare (origin lock)",
      description:
        "Refuses everyone who reaches the panel at this hostname directly, you included. Turn it on only once the hostname is proxied through Cloudflare.",
      checked: draft.originLock,
      disabled,
      onToggle: (originLock) => Message.Edited({ draft: { ...draft, originLock } }),
    }),
  ];
};

const settled = SettleUnsaved.make({ name: NAME }).pipe(Command.asNoop);

const isIntegrationId = Schema.is(Ids.IntegrationId);

export const PanelHostnameForm = Html.component({
  name: "PanelHostnameForm",
  props: Schema.Struct({ saved: SavedPanelAddress }),
  model: Model,
  message: Message,
  queries: {
    gates: { query: CheckAccess, args: () => ({ checks: [SAVE] }) },
    organisations: { query: ListOrganisations, args: () => ({}) },
    integrations: {
      queryMany: ListIntegrations,
      args: ({ props, model, queries }) => {
        const { draft } = editOf(props.saved, seed, model.held);
        const hostname = typedHostname(draft);
        return Str.isEmpty(hostname) || hostnameProblem(hostname) !== null
          ? []
          : (retainedQueryValue(queries.organisations)?.organisations ?? []).map(({ id }) => ({
              params: { orgId: id },
            }));
      },
    },
  },
}).make({
  init: () => ({ held: null, frozen: false, problem: null }),
  update: {
    Edited: ($, { draft }) =>
      $.model.frozen
        ? $.model
        : $.evolve({
            held: { base: editOf($.props.saved, seed, $.model.held).base, draft },
            problem: null,
          }),
    PickedIntegration: ($, { value }) => {
      const { base, draft } = editOf($.props.saved, seed, $.model.held);
      return $.model.frozen
        ? $.model
        : $.evolve({
            held: { base, draft: { ...draft, integration: isIntegrationId(value) ? value : null } },
            problem: null,
          });
    },
    Submitted: ($) => {
      const { dirty, moved, blocked } = formOf($.props.saved, $.model, $.queries);
      if (blocked !== null) return $.run(Announce.make({ text: blocked }).pipe(Command.asNoop));
      return dirty && !moved
        ? $.run(SaveUnsaved.make({ names: [NAME] }).pipe(Command.asNoop))
        : $.model;
    },
    Ordered: ($, { order }) => {
      if (order === "discard") return $.set({ held: null, frozen: false, problem: null });
      if (order === "freeze") return $.evolve({ frozen: true });
      const { dirty, moved, blocked, payload } = formOf($.props.saved, $.model, $.queries);
      if (!dirty || moved || blocked !== null) return $.evolve({ frozen: false }).run(settled);
      return $.evolve({ frozen: true, problem: null }).run(
        SetPanelHostname.make({ payload }).pipe(
          thenRefetched,
          Command.match({
            onSuccess: () => Message.SucceededSave(),
            onFailure: (error) => Message.FailedSave({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    SucceededSave: ($) =>
      $.set({ held: null, frozen: false, problem: null })
        .send(ToastProvider, notice("success", "Panel hostname saved"))
        .run(settled),
    FailedSave: ($, { problem }) => $.evolve({ frozen: false, problem }).run(settled),
  },
  subscriptions: ({ model, props, queries }) => {
    const { dirty, moved, blocked } = formOf(props.saved, model, queries);
    return holdUnsaved({
      name: NAME,
      dirty,
      blocked: blocked !== null || moved,
      onOrder: (order) => Message.Ordered({ order }),
    });
  },
  view: (h, model) => {
    const form = formOf(h.props.saved, model, h.queries);
    const { draft, hostname, blocked, moved } = form;
    const disabled = !gateOf(h.queries.gates, SAVE).allowed;
    return TitledGroup(h, {
      id: h.id("address"),
      icon: "link",
      title: NAME,
      children: [
        UnsavedForm(h, {
          name: NAME,
          frozen: model.frozen,
          moved: moved && !Equal.equals(draft, seed(h.props.saved)),
          problem: model.problem,
          onSubmit: Message.Submitted(),
          onRestart: Message.Ordered({ order: "discard" }),
          children: [
            TextRow(h, {
              key: "hostname",
              label: "Panel hostname",
              description:
                "Must not be claimed by a server. Leave blank to serve the panel on loopback only. No server can claim an address the panel left for 30 days.",
              value: draft.hostname,
              placeholder: "panel.example.org",
              mono: true,
              error: blocked,
              disabled,
              onUpdate: (next) => Message.Edited({ draft: { ...draft, hostname: next } }),
            }),
            ...(Str.isEmpty(hostname) ? [] : ZoneRows(h, { ...form, disabled })),
          ],
        }),
      ],
    });
  },
});
