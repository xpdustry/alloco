import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { AccountOrgNodeClient } from "../access/accountOrgNodeApi.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetMe } from "../api/session.ts";
import { Button } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";
import { failureNotice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { StopViewing } from "./accountCommands.ts";

const ViewAsMessage = UiSchema.TaggedEnum({
  ClickedExit: {},
  SettledExit: {},
  FailedExit: { problem: Problem },
});

const clock = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, { locale: "en-GB", hour: "2-digit", minute: "2-digit" });

const ViewAsBannerNoDeps = Html.component({
  name: "ViewAsBanner",
  model: Schema.Struct({ leaving: Schema.Boolean }),
  message: ViewAsMessage,
  queries: { me: { query: GetMe, args: () => ({}) } },
}).make({
  init: () => ({ leaving: false }),
  update: {
    ClickedExit: ($) =>
      $.model.leaving
        ? $.model
        : $.set({ leaving: true }).run(
            StopViewing.make().pipe(
              Command.match({
                onSuccess: () => ViewAsMessage.SettledExit(),
                onFailure: (error) => ViewAsMessage.FailedExit({ problem: problemOf(error) }),
              }),
            ),
          ),
    SettledExit: ($) => $.set({ leaving: false }),
    FailedExit: ($, { problem }) =>
      $.set({ leaving: false }).send(
        ToastProvider,
        failureNotice("Could not exit the view", problem),
      ),
  },
  view: (h, { leaving }) => {
    const me = retainedQueryValue(h.queries.me);
    if (me === null || me.viewing === null) return h.div.attr("hidden", "");
    return h.section
      .class(
        "relative z-20 shrink-0 border-b border-info-border bg-info-surface pt-safe desk:rounded-t-xl",
      )
      .attr("aria-label", "Viewing as someone else")
      .children(
        h.div.class("flex min-h-10 items-center gap-2 px-4 py-1 text-sm").children(
          Icon(h, "eye", "text-info-foreground"),
          h.p
            .class("flex min-w-0 flex-1 whitespace-pre")
            .children(
              "Viewing as ",
              h.strong.class("truncate font-semibold").children(me.person.username),
              ", read-only",
              h.span
                .class("text-muted-foreground max-sm:sr-only")
                .children(` until ${clock(me.viewing.until)}`),
            ),
          Button(h, {
            size: "sm",
            loading: leaving,
            onPress: ViewAsMessage.ClickedExit(),
            children: ["Exit"],
          }),
        ),
      );
  },
});

export const ViewAsBanner = ViewAsBannerNoDeps.pipe(
  Component.provide(StopViewing.layerLasting.pipe(Layer.provide(AccountOrgNodeClient.layer))),
);
