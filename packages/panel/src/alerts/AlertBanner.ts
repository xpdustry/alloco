import { Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { Asked, ask, ShellDialogs } from "../shell/ShellDialogs.ts";
import { Button } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";
import { notificationsQuery } from "./alertsApi.ts";

const Message = UiSchema.TaggedEnum({
  ClickedLater: { id: Ids.AlertId },
  ClickedSave: {},
});

export const AlertBanner = Html.component({
  name: "AlertBanner",
  props: Schema.Struct({ orgId: Schema.NullOr(Ids.OrgId) }),
  model: Schema.Struct({ dismissed: Schema.NullOr(Ids.AlertId) }),
  message: Message,
  queries: { notifications: notificationsQuery },
}).make({
  init: () => ({ dismissed: null }),
  update: {
    ClickedLater: ($, { id }) => $.set({ dismissed: id }),
    ClickedSave: ($) => $.send(ShellDialogs, ask(Asked.SaveMasterKey())),
  },
  view: (h, { dismissed }) => {
    const warning = retainedQueryValue(h.queries.notifications)?.alerts.find(
      (alert) => alert.kind === "master_key_not_backed_up" && alert.id !== dismissed,
    );
    if (warning === undefined) return h.div.attr("hidden", "");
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
                onPress: Message.ClickedLater({ id: warning.id }),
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
