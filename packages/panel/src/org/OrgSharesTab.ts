import { Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ReadState } from "../account/shared/ReadState.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { RetryReads } from "../api/refetch.ts";
import { ListShares } from "../api/sharedQueries.ts";
import { Badge } from "../ui/Badge.ts";
import { Button } from "../ui/Button.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { Icon } from "../ui/Icons.ts";
import { activeShares, sharesBySource } from "./shareChoices.ts";
import { ShareRows } from "./ShareRows.ts";
import { ShareServerDialog } from "./ShareServerDialog.ts";

const OrgSharesMessage = UiSchema.TaggedEnum({
  ToggledSharing: { open: Schema.Boolean },
  ClickedRetry: {},
});
const Message = OrgSharesMessage;

const NOTE = "border-b px-4 py-2.5 text-xs text-pretty text-muted-foreground";

export const OrgSharesTab = Html.component({
  name: "OrgSharesTab",
  props: Schema.Struct({ orgId: Ids.OrgId }),
  model: Schema.Struct({ sharing: Schema.Boolean }),
  message: Message,
  queries: {
    shares: { query: ListShares, args: ({ props: { orgId } }) => ({ params: { orgId } }) },
  },
}).make({
  init: () => ({ sharing: false }),
  update: {
    ToggledSharing: ($, { open }) => $.evolve({ sharing: open }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, { sharing }) => {
    const { orgId } = h.props;
    return h.div.class("contents").children(
      ReadState(h, {
        result: h.queries.shares,
        what: "the shares",
        onRetry: Message.ClickedRetry(),
        children: ({ incoming, outgoing }) => {
          const sources = sharesBySource(incoming);
          const shared = activeShares(outgoing);
          return [
            TitledGroup(h, {
              id: h.id("incoming"),
              icon: "incoming",
              title: "Incoming",
              count: `${activeShares(incoming).length}`,
              children: [
                sources.length === 0
                  ? h.div
                      .class(
                        "flex flex-col items-start gap-2 px-4 py-4 text-sm text-muted-foreground",
                      )
                      .children(
                        h.p(
                          "Give another organisation this ID so they can share a server with you.",
                        ),
                        CopyValue(h, {
                          key: "id",
                          props: { text: orgId, what: "Organisation ID" },
                        }),
                      )
                  : h.div.children(
                      h.p
                        .class(NOTE)
                        .children(
                          "Your servers can wait for these servers to start. Their settings remain private.",
                        ),
                      h.div.children(
                        sources.map((source) =>
                          h.section
                            .key(source.orgId)
                            .class("border-b last:border-b-0")
                            .children(
                              h.h3
                                .class(
                                  "flex items-center gap-2 border-b border-border/60 bg-muted/30 px-4 py-2 text-xs font-medium wrap-anywhere text-muted-foreground",
                                )
                                .children(
                                  `From ${source.name}`,
                                  Badge(h, { variant: "secondary" }).children(
                                    `${source.shares.length}`,
                                  ),
                                ),
                              ShareRows(h, {
                                key: source.orgId,
                                props: {
                                  label: `Shared by ${source.name}`,
                                  shares: source.shares,
                                  shows: "server",
                                },
                              }),
                            ),
                        ),
                      ),
                    ),
              ],
            }),
            TitledGroup(h, {
              id: h.id("outgoing"),
              icon: "outgoing",
              title: "Outgoing",
              count: `${shared.length}`,
              actions: [
                Button(h, {
                  onPress: Message.ToggledSharing({ open: true }),
                  children: [Icon(h, "plus"), "Share server"],
                }),
              ],
              children: [
                shared.length === 0
                  ? h.p
                      .class("px-4 py-3.5 text-sm text-pretty text-muted-foreground")
                      .children(
                        "No servers shared yet. A share lets another organisation wait for your server to start without seeing its settings.",
                      )
                  : h.div.children(
                      h.p
                        .class(NOTE)
                        .children(
                          "Other organisations can start their servers after shared servers. Server details remain private.",
                        ),
                      ShareRows(h, {
                        key: "outgoing",
                        props: {
                          label: "Shared by this organisation",
                          shares: shared,
                          shows: "both",
                        },
                      }),
                    ),
              ],
            }),
            ShareServerDialog(h, {
              key: "share",
              props: { orgId, open: sharing, scope: null, outgoing },
              onEmit: { Closed: () => Message.ToggledSharing({ open: false }) },
            }),
          ];
        },
      }),
    );
  },
});
