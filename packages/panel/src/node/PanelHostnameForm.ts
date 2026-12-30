import { type Access, ApprovedDomains, Gateway, Ids } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, type Component, type Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { gateOf } from "../api/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetMe } from "../api/session.ts";
import { CheckAccess, ListIntegrations } from "../api/sharedQueries.ts";
import { Announce } from "../ui/Announcer.ts";
import { formDraft, heldOf } from "../ui/formDraft.ts";
import { SelectRow, SwitchRow, TextRow } from "../ui/FormRows.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { thenRefetched, UnsavedForm } from "../ui/settingsForm.ts";
import { TitledGroup } from "../ui/TitledGroup.ts";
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
  SawSaved: {},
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

const form = formDraft({
  nameOf: () => NAME,
  seed,
  words: {
    hostname: "the hostname",
    integration: "the Cloudflare integration",
    originLock: "the origin lock",
  },
});

const editOf = (saved: SavedPanelAddress, { held }: typeof Model.Type) =>
  held === null ? form.start(saved) : form.current(held, saved, false);

const Model = Schema.Struct({
  held: Schema.NullOr(heldOf(SavedPanelAddress, Draft)),
  frozen: Schema.Boolean,
  problem: Schema.NullOr(Problem),
});

const typedHostname = (draft: Draft) => ApprovedDomains.normalize(draft.hostname);

const formOf = (
  saved: SavedPanelAddress,
  model: typeof Model.Type,
  queries: {
    readonly organisations: Query.Result<typeof GetMe>;
    readonly integrations: Component.KeyedResults<typeof ListIntegrations>;
  },
) => {
  const edit = editOf(saved, model);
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

/** As in `settingsForm`. A choice that a blank hostname hides is over too. */
const isOver = (
  saved: SavedPanelAddress,
  model: typeof Model.Type,
  queries: Parameters<typeof formOf>[2],
) =>
  model.held !== null &&
  !(formOf(model.held.base, model, queries).dirty && formOf(saved, model, queries).dirty);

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
    organisations: { query: GetMe, args: () => ({}) },
    integrations: {
      queryMany: ListIntegrations,
      args: ({ props, model, queries }) => {
        const { draft } = editOf(props.saved, model);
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
  onPropsChange: ({ saved }, previous) =>
    Equal.equals(saved, previous.saved) ? undefined : Message.SawSaved(),
  update: {
    SawSaved: ($) =>
      !$.model.frozen && isOver($.props.saved, $.model, $.queries)
        ? $.evolve({ held: null, problem: null })
        : $.model,
    Edited: ($, { draft }) =>
      $.model.frozen
        ? $.model
        : $.evolve({
            held: { ...editOf($.props.saved, $.model), draft },
            problem: null,
          }),
    PickedIntegration: ($, { value }) => {
      const held = editOf($.props.saved, $.model);
      return $.model.frozen
        ? $.model
        : $.evolve({
            held: {
              ...held,
              draft: { ...held.draft, integration: isIntegrationId(value) ? value : null },
            },
            problem: null,
          });
    },
    Submitted: ($) => {
      const { dirty, blocked } = formOf($.props.saved, $.model, $.queries);
      if (blocked !== null) return $.run(Announce.make({ text: blocked }).pipe(Command.asNoop));
      return dirty ? $.run(SaveUnsaved.make({ names: [NAME] }).pipe(Command.asNoop)) : $.model;
    },
    Ordered: ($, { order }) => {
      if (order === "discard") return $.set({ held: null, frozen: false, problem: null });
      if (order === "freeze") return $.evolve({ frozen: true });
      if (order === "release") return $.evolve({ frozen: false });
      const { base, draft, dirty, blocked, payload } = formOf($.props.saved, $.model, $.queries);
      if (!dirty || blocked !== null)
        return $.evolve({ held: (held) => (dirty ? held : null), frozen: false }).run(settled);
      return $.evolve({ held: { base, draft, notice: null }, frozen: true, problem: null }).run(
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
    FailedSave: ($, { problem }) =>
      $.evolve(
        isOver($.props.saved, $.model, $.queries)
          ? { held: null, frozen: false, problem: null }
          : { frozen: false, problem },
      ).run(settled),
  },
  subscriptions: ({ model, props, queries }) => {
    const { dirty, blocked } = formOf(props.saved, model, queries);
    return holdUnsaved({
      name: NAME,
      dirty: dirty || model.frozen,
      blocked: blocked !== null,
      onOrder: (order) => Message.Ordered({ order }),
    });
  },
  view: (h, model) => {
    const shown = formOf(h.props.saved, model, h.queries);
    const { draft, hostname, blocked, notice: said } = shown;
    const disabled = !gateOf(h.queries.gates, SAVE).allowed;
    return TitledGroup(h, {
      id: h.id("address"),
      icon: "link",
      title: NAME,
      children: [
        UnsavedForm(h, {
          name: NAME,
          frozen: model.frozen,
          notice: said,
          problem: model.problem,
          onSubmit: Message.Submitted(),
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
            ...(Str.isEmpty(hostname) ? [] : ZoneRows(h, { ...shown, disabled })),
          ],
        }),
      ],
    });
  },
});
