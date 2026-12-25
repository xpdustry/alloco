import type { Access, Gateway } from "@alloco/contract";
import { Gateway as Gateways } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { gateOf } from "../account/shared/accessGates.ts";
import { GetGateway, GetSystem } from "../account/shared/accountOrgNodeApi.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, GetNodeIdentity } from "../api/sharedQueries.ts";
import { StatusDot } from "../ui/Badge.ts";
import { Callout, InlineCallout } from "../ui/Callout.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { ValueRow, WideRow } from "../ui/FormRows.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { ReconcileGateway } from "./nodeCommands.ts";
import { asSentence, gatewayFailure, isDetached, NOT_SYNCED, syncOf } from "./nodeHealthReport.ts";
import { PanelHostnameForm } from "./PanelHostnameForm.ts";

const GatewayMessage = UiSchema.TaggedEnum({
  ClickedSync: {},
  SucceededSync: { status: Gateways.GatewayStatus },
  FailedSync: { problem: Problem },
  ClickedRetry: {},
});
const Message = GatewayMessage;
type Message = typeof Message.Type;

const SYNC: Access.Check = { action: "gateway.reconcile", targets: {} };

const StateRows = (h: Html.H<Message>, gateway: Gateway.GatewayStatus, detached: boolean) => {
  const { tone, label } = syncOf(gateway, detached);
  const { desiredRevision, appliedRevision, lastAppliedAt, failures } = gateway;
  return [
    ValueRow(h, {
      key: "state",
      label: "State",
      description:
        lastAppliedAt === null
          ? ["No configuration applied yet."]
          : [
              `Revision ${appliedRevision ?? "unknown"}, applied `,
              RelativeTime(h, { key: "applied", props: { at: lastAppliedAt } }),
            ],
      children: [
        h.span
          .class("inline-flex items-center gap-1.5 text-sm")
          .children(StatusDot(h, tone), label),
      ],
    }),
    detached || desiredRevision === null || desiredRevision === appliedRevision
      ? null
      : ValueRow(h, {
          key: "waiting",
          label: "Waiting to apply",
          children: [h.span.class("text-sm").children(`Revision ${desiredRevision}`)],
        }),
    detached || failures === 0
      ? null
      : ValueRow(h, {
          key: "failures",
          label: "Failed pushes",
          children: [h.span.class("text-sm tabular-nums").children(`${failures}`)],
        }),
  ];
};

const FailureRow = (
  h: Html.H<Message>,
  error: Gateway.GatewayStatus["lastError"],
  detached: boolean,
) => {
  if (detached)
    return WideRow(h, {
      key: "detached",
      children: [
        InlineCallout(h, {
          tone: "note",
          text: "This node does not manage a Caddy container, and no external Caddy instance responded on the admin socket. Routes for servers and the panel will sync once a gateway is reachable.",
        }),
      ],
    });
  return error === null
    ? null
    : WideRow(h, {
        key: "error",
        children: [
          Callout(h, {
            tone: "danger",
            title: gatewayFailure(error.tag),
            children: [
              h.p(asSentence(error.detail)),
              h.p
                .class("text-xs text-muted-foreground")
                .children(RelativeTime(h, { key: "failed", props: { at: error.at } })),
            ],
          }),
        ],
      });
};

export const GatewaySection = Html.component({
  name: "GatewaySection",
  props: Schema.Struct({ manages: Schema.Boolean }),
  model: Schema.Struct({ syncing: Schema.Boolean }),
  message: Message,
  queries: {
    gateway: {
      query: GetGateway,
      args: ({ props }) => (props.manages ? {} : undefined),
    },
    system: { query: GetSystem, args: () => ({}) },
    identity: { query: GetNodeIdentity, args: () => ({}) },
    gates: { query: CheckAccess, args: () => ({ checks: [SYNC] }) },
  },
}).make({
  init: () => ({ syncing: false }),
  update: {
    ClickedSync: ($) =>
      $.model.syncing
        ? $.model
        : $.evolve({ syncing: true }).run(
            ReconcileGateway.make({}).pipe(
              Command.match({
                onSuccess: (status) => Message.SucceededSync({ status }),
                onFailure: (error) => Message.FailedSync({ problem: problemOf(error) }),
              }),
            ),
          ),
    SucceededSync: ($, { status: { state, lastError } }) =>
      $.evolve({ syncing: false }).send(
        ToastProvider,
        state === "synced"
          ? notice("success", "Gateway configuration updated")
          : notice("danger", NOT_SYNCED[state], lastError?.detail),
      ),
    FailedSync: ($, { problem }) =>
      $.evolve({ syncing: false }).send(
        ToastProvider,
        failureNotice("Could not sync the gateway", problem),
      ),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, { syncing }) => {
    const { manages } = h.props;
    const { gateway, system, identity, gates } = h.queries;
    const status = retainedQueryValue(system)?.gateway ?? null;
    const known = manages ? retainedQueryValue(gateway) : (status?.config ?? null);
    const addresses = retainedQueryValue(identity)?.node.addresses ?? [];
    const detached = known !== null && isDetached(known, status?.container ?? null);
    return h.div.class("contents").children(
      TitledGroup(h, {
        id: h.id("gateway"),
        icon: "gateway",
        title: "Gateway",
        actions: [
          GatedButton(h, {
            key: "sync",
            props: {
              label: "Sync gateway",
              icon: "refresh",
              gate: gateOf(gates, SYNC),
              loading: syncing,
            },
            onEmit: { Pressed: () => Message.ClickedSync() },
          }),
        ],
        children: [
          h.div.class("contents").children(
            ReadState<unknown, unknown, Message, ReadonlyArray<never>>(h, {
              result: manages ? gateway : system,
              what: "the gateway",
              className: "p-4",
              onRetry: Message.ClickedRetry(),
              children: () => [],
            }),
          ),
          h.div.class("contents").children(
            ...(known === null ? [] : StateRows(h, known, detached)),
            known === null ? null : FailureRow(h, known.lastError, detached),
            ValueRow(h, {
              key: "addresses",
              label: "Public addresses",
              description: "Configured with ALLOCO_NODE_ADDRESSES.",
              children:
                addresses.length === 0
                  ? [
                      h.span
                        .class("text-sm text-muted-foreground")
                        .children(retainedQueryValue(identity) === null ? "Unknown" : "None"),
                    ]
                  : [
                      h.div
                        .class("flex min-w-0 flex-wrap justify-end gap-x-3 pointer-coarse:gap-y-5")
                        .children(
                          addresses.map((address) =>
                            CopyValue(h, {
                              key: address,
                              props: { text: address, what: "Public address", long: "wrap" },
                            }),
                          ),
                        ),
                    ],
            }),
          ),
        ],
      }),
      manages && known !== null
        ? PanelHostnameForm(h, { key: "hostname", props: { saved: known } })
        : null,
    );
  },
});
