import { Access, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { gateOf } from "../api/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetMe } from "../api/session.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { makeConfirmAction } from "../ui/makeConfirmAction.ts";
import { OrganisationMark } from "../ui/OrganisationMark.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { RemoveButton } from "../ui/RemoveButton.ts";
import { RevokeShare } from "./orgCommands.ts";

const Shows = Schema.Literals(["server", "receiver", "both"]);

const { definition: RevokeShareDialog } = makeConfirmAction({
  name: "RevokeShareDialog",
  target: Schema.Struct({ id: Ids.ShareId, shows: Shows }),
  describe: ({ shows }) => ({
    title: "Revoke share?",
    description: `${shows === "server" ? "This" : "The receiving"} organisation's servers will skip this dependency and log a warning.`,
    confirmLabel: "Revoke",
  }),
  run: ({ id }) => RevokeShare.make({ params: { shareId: id } }),
  done: "Share revoked",
});

const ShareRowsMessage = UiSchema.TaggedEnum({
  ClickedRevoke: { id: Ids.ShareId },
  ClosedRevoke: {},
});
const Message = ShareRowsMessage;

const revokeCheck = (id: Ids.ShareId): Access.Check => ({
  action: "share.revoke",
  targets: { resource: id },
});

const ReceiverName = <M>(h: Html.H<M>, id: Ids.OrgId, name: string | undefined) =>
  name === undefined
    ? h.span
        .class("inline-flex min-w-0 flex-wrap items-baseline gap-x-1.5")
        .children(
          "Another organisation",
          h.span.class("font-mono text-xs wrap-anywhere text-muted-foreground").children(id),
        )
    : h.span
        .class("inline-flex min-w-0 items-center gap-1.5")
        .children(
          OrganisationMark(h, { id, name, small: true }),
          h.span.class("min-w-0 wrap-anywhere").children(name),
        );

export const ShareRows = Html.component({
  name: "ShareRows",
  props: Schema.Struct({
    label: Schema.String,
    shares: Schema.Array(Access.Share),
    shows: Shows,
  }),
  model: Schema.Struct({
    revoking: Schema.NullOr(Ids.ShareId),
  }),
  message: Message,
  queries: {
    organisations: {
      query: GetMe,
      args: ({ props: { shows } }) => (shows === "server" ? undefined : {}),
    },
    gates: {
      query: CheckAccess,
      args: ({ props: { shares } }) =>
        shares.length === 0 ? undefined : { checks: shares.map(({ id }) => revokeCheck(id)) },
    },
  },
}).make({
  init: () => ({ revoking: null }),
  update: {
    ClickedRevoke: ($, { id }) => $.set({ revoking: id }),
    ClosedRevoke: ($) => $.set({ revoking: null }),
  },
  view: (h, { revoking }) => {
    const { label, shares, shows } = h.props;
    const names = retainedQueryValue(h.queries.organisations)?.organisations ?? [];
    return h.div.class("contents").children(
      h.ul
        .class("divide-y divide-border/60")
        .attr("aria-label", label)
        .children(
          shares.map(({ id, name, receivingOrganisationId, createdAt }) =>
            h.li
              .key(id)
              .class("flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm")
              .children(
                h.span
                  .class("flex min-w-0 flex-1 basis-56 flex-wrap items-center gap-x-1.5")
                  .children(
                    shows === "receiver"
                      ? null
                      : h.span.class("font-medium wrap-anywhere").children(name),
                    shows === "both"
                      ? h.span.class("text-muted-foreground").children("with")
                      : null,
                    shows === "server"
                      ? null
                      : ReceiverName(
                          h,
                          receivingOrganisationId,
                          names.find((each) => each.id === receivingOrganisationId)?.name,
                        ),
                  ),
                h.span
                  .class("inline-flex gap-1 text-xs text-muted-foreground")
                  .children("Shared", RelativeTime(h, { key: id, props: { at: createdAt } })),
                RemoveButton(h, {
                  key: `revoke:${id}`,
                  label: `Revoke share of ${name}`,
                  gate: gateOf(h.queries.gates, revokeCheck(id)),
                  onPress: Message.ClickedRevoke({ id }),
                }),
              ),
          ),
        ),
      RevokeShareDialog(h, {
        key: "revoke",
        props: { target: revoking === null ? null : { id: revoking, shows } },
        onEmit: { Closed: () => Message.ClosedRevoke() },
      }),
    );
  },
});
