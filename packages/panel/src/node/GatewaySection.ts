import type { Gateway } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetGateway, GetSystem } from "../account/shared/accountOrgNodeApi.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetNodeIdentity } from "../api/sharedQueries.ts";
import { StatusDot } from "../ui/Badge.ts";
import { Callout } from "../ui/Callout.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { ValueRow, WideRow } from "../ui/FormRows.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { Awaited } from "../ui/Together.ts";
import { asSentence, gatewayFailure, isDetached, syncOf } from "./nodeHealthReport.ts";
import { PanelHostnameForm } from "./PanelHostnameForm.ts";
import { SyncGatewayButton } from "./SyncGatewayButton.ts";

const GatewayMessage = UiSchema.TaggedEnum({
  ClickedRetry: {},
});
const Message = GatewayMessage;
type Message = typeof Message.Type;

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
        Callout(h, {
          tone: "note",
          title: "No gateway is connected",
          children: ["Domains start working once a Caddy gateway answers on its admin socket."],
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
  model: Schema.Struct({}),
  message: Message,
  queries: {
    gateway: {
      query: GetGateway,
      args: ({ props }) => (props.manages ? {} : undefined),
    },
    system: { query: GetSystem, args: () => ({}) },
    identity: { query: GetNodeIdentity, args: () => ({}) },
  },
}).make({
  init: () => ({}),
  update: {
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h) => {
    const { manages } = h.props;
    const { gateway, system, identity } = h.queries;
    const status = retainedQueryValue(system)?.gateway ?? null;
    const known = manages ? retainedQueryValue(gateway) : (status?.config ?? null);
    const addresses = retainedQueryValue(identity)?.node.addresses ?? [];
    const detached = known !== null && isDetached(known, status?.container ?? null);
    return h.div.class("contents").children(
      // Without a container, the gateway may turn out not to be connected.
      Awaited(h, AsyncResult.isInitial(system) || AsyncResult.isInitial(identity)),
      TitledGroup(h, {
        id: h.id("gateway"),
        icon: "gateway",
        title: "Gateway",
        actions: [SyncGatewayButton(h, { key: "sync", props: { size: "default" } })],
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
