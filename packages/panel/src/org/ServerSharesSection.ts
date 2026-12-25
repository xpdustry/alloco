import { Access, Ids } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { gateOf } from "../account/shared/accessGates.ts";
import { AccountOrgNodeClient } from "../account/shared/accountOrgNodeApi.ts";
import { TEXT_LINK } from "../account/shared/linkLooks.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { ListOrganisations } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, ListShares } from "../api/sharedQueries.ts";
import { paths } from "../navigation/routes.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Link } from "../ui/Link.ts";
import { CreateShare, RevokeShare } from "./orgCommands.ts";
import { sharesOf } from "./shareChoices.ts";
import { ShareRows } from "./ShareRows.ts";
import { ShareServerDialog } from "./ShareServerDialog.ts";

const ServerSharesMessage = UiSchema.TaggedEnum({
  ToggledSharing: { open: Schema.Boolean },
  ClickedRetry: {},
});
const Message = ServerSharesMessage;

const listCheck = (orgId: Ids.OrgId): Access.Check => ({
  action: "share.list",
  targets: { org: orgId },
});

const shareCheck = (unitId: Ids.UnitId): Access.Check => ({
  action: "share.create",
  targets: { scope: Access.unitScope(unitId) },
});

const ServerSharesSectionNoDeps = Html.component({
  name: "ServerSharesSection",
  props: Schema.Struct({ orgId: Ids.OrgId, unitId: Ids.UnitId }),
  model: Schema.Struct({ sharing: Schema.Boolean }),
  message: Message,
  queries: {
    gates: {
      query: CheckAccess,
      args: ({ props: { orgId, unitId } }) => ({ checks: [listCheck(orgId), shareCheck(unitId)] }),
    },
    organisations: { query: ListOrganisations, args: () => ({}) },
    shares: {
      query: ListShares,
      args: ({ props: { orgId }, queries }) =>
        gateOf(queries.gates, listCheck(orgId)).allowed ? { params: { orgId } } : undefined,
    },
  },
}).make({
  init: () => ({ sharing: false }),
  update: {
    ToggledSharing: ($, { open }) => $.evolve({ sharing: open }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, { sharing }) => {
    const { orgId, unitId } = h.props;
    const { gates, organisations, shares: read } = h.queries;
    const scope = Access.unitScope(unitId);
    const outgoing = retainedQueryValue(read)?.outgoing ?? null;
    const shares = sharesOf(outgoing ?? [], scope);
    const alone = retainedQueryValue(organisations)?.organisations.length === 1;
    if (!gateOf(gates, listCheck(orgId)).allowed) return h.div.attr("hidden", "");
    if (alone && outgoing !== null && shares.length === 0) return h.div.attr("hidden", "");
    return h.div.class("contents").children(
      TitledGroup(h, {
        id: h.id("shares"),
        icon: "share",
        title: "Startup sharing",
        description:
          "Other organisations can start their servers after this one. Server details stay private.",
        count: outgoing === null ? undefined : `${shares.length}`,
        actions: [
          Link(h, paths.organisation(orgId, "shared"))
            .class(TEXT_LINK, "text-xs text-muted-foreground hover:text-foreground")
            .children("All shares"),
          GatedButton(h, {
            key: "share",
            props: {
              label: "Share",
              icon: "plus",
              gate: gateOf(gates, shareCheck(unitId)),
              disabled: outgoing === null,
            },
            onEmit: { Pressed: () => Message.ToggledSharing({ open: true }) },
          }),
        ],
        children: [
          h.div.class("contents").children(
            ReadState(h, {
              result: read,
              what: "the shares",
              className: "p-4",
              onRetry: Message.ClickedRetry(),
              children: () => [
                shares.length === 0
                  ? h.p
                      .class("px-4 py-3.5 text-sm text-muted-foreground")
                      .children("Not shared yet.")
                  : ShareRows(h, {
                      key: "rows",
                      props: {
                        label: "Shared with other organisations",
                        shares,
                        shows: "receiver",
                      },
                    }),
              ],
            }),
          ),
        ],
      }),
      ShareServerDialog(h, {
        key: "dialog",
        props: { orgId, open: sharing, scope, outgoing: outgoing ?? [] },
        onEmit: { Closed: () => Message.ToggledSharing({ open: false }) },
      }),
    );
  },
});

export const ServerSharesSection = ServerSharesSectionNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      CheckAccess.layerLive,
      ListShares.layerLive,
      CreateShare.layerLasting,
      RevokeShare.layerLasting,
    ).pipe(Layer.provide(AccountOrgNodeClient.layer)),
  ),
);
