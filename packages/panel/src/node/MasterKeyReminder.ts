import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { gateOf } from "../account/shared/accessGates.ts";
import { AccountOrgNodeClient, GetMasterKey } from "../account/shared/accountOrgNodeApi.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { Asked, ask, ShellDialogs } from "../shell/ShellDialogs.ts";
import { Button } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";
import { MASTER_KEY_CHECK } from "./MasterKeyDialog.ts";

const Message = UiSchema.TaggedEnum({ ClickedSave: {}, ClickedLater: {} });

/** Shown to node admins until one of them saved the master key. "Later" hides it until a reload. */
const MasterKeyReminderNoDeps = Html.component({
  name: "MasterKeyReminder",
  model: Schema.Struct({ later: Schema.Boolean }),
  message: Message,
  queries: {
    gates: { query: CheckAccess, args: () => ({ checks: [MASTER_KEY_CHECK] }) },
    status: {
      query: GetMasterKey,
      args: ({ queries }) => (gateOf(queries.gates, MASTER_KEY_CHECK).allowed ? {} : undefined),
    },
  },
}).make({
  init: () => ({ later: false }),
  update: {
    ClickedSave: ($) => $.send(ShellDialogs, ask(Asked.SaveMasterKey())),
    ClickedLater: ($) => $.set({ later: true }),
  },
  view: (h, { later }) => {
    const status = retainedQueryValue(h.queries.status);
    if (later || status === null || status.masterKeyBackedUpAt !== null)
      return h.div.attr("hidden", "");
    return h.section
      .class(
        "relative z-20 shrink-0 border-b border-warning-border bg-warning-surface pt-safe desk:rounded-t-xl",
      )
      .attr("aria-label", "Master key reminder")
      .children(
        h.div
          .class("flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-1.5 text-sm")
          .children(
            h.p
              .class("flex min-w-0 flex-1 basis-64 items-start gap-2")
              .children(
                Icon(h, "key", "mt-0.5 size-4 shrink-0 text-warning-foreground"),
                h.span.children(
                  h.strong.class("font-semibold").children("Save your master key."),
                  " Without it, a restored database cannot decrypt its secrets.",
                ),
              ),
            h.div.class("ml-auto flex items-center gap-2").children(
              Button(h, {
                size: "sm",
                variant: "ghost",
                onPress: Message.ClickedLater(),
                children: ["Later"],
              }),
              Button(h, {
                size: "sm",
                opensDialog: true,
                onPress: Message.ClickedSave(),
                children: ["Save key"],
              }),
            ),
          ),
      );
  },
});

export const MasterKeyReminder = MasterKeyReminderNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(CheckAccess.layerLive, GetMasterKey.layerLive).pipe(
      Layer.provide(AccountOrgNodeClient.layer),
    ),
  ),
);
