import { Gateway, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { Gate } from "../account/shared/accessGates.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { TestIntegration } from "./orgCommands.ts";

const DiscordStatusMessage = UiSchema.TaggedEnum({
  ClickedTest: {},
  SucceededTest: {},
  FailedTest: { problem: Problem },
  ClickedReplace: {},
});
const Message = DiscordStatusMessage;

const Events = UiSchema.TaggedEnum({ ClickedReplace: {} });

const LIST = new Intl.ListFormat("en", { type: "conjunction" });

const counted = (count: number, one: string, many: string) =>
  count === 0 ? [] : [`${count} ${count === 1 ? one : many}`];

const discordSummary = (discord: Gateway.DiscordState) => {
  const sends = LIST.format([
    "problems",
    ...(discord.startsAndStops ? ["starts", "stops"] : []),
    ...(discord.deploys ? ["deploys"] : []),
  ]);
  const pinged = LIST.format([
    ...counted(discord.pingUsers.length, "person", "people"),
    ...counted(discord.pingRoles.length, "role", "roles"),
  ]);
  return Str.isEmpty(pinged) ? `Sends ${sends}.` : `Sends ${sends}. New problems ping ${pinged}.`;
};

export const DiscordStatus = Html.component({
  name: "DiscordStatus",
  props: Schema.Struct({
    orgId: Ids.OrgId,
    integrationId: Ids.IntegrationId,
    discord: Gateway.DiscordState,
    gate: Gate,
    replaceGate: Gate,
  }),
  model: Schema.Struct({ pending: Schema.Boolean, problem: Schema.NullOr(Problem) }),
  message: Message,
  events: Events,
}).make({
  init: () => ({ pending: false, problem: null }),
  update: {
    ClickedTest: ($) =>
      $.model.pending
        ? $.model
        : $.set({ pending: true, problem: null }).run(
            TestIntegration.make({
              params: { orgId: $.props.orgId, integrationId: $.props.integrationId },
            }).pipe(
              Command.match({
                onSuccess: () => Message.SucceededTest(),
                onFailure: (error) => Message.FailedTest({ problem: problemOf(error) }),
              }),
            ),
          ),
    SucceededTest: ($) =>
      $.set({ pending: false, problem: null }).send(
        ToastProvider,
        notice("success", "Test message sent"),
      ),
    FailedTest: ($, { problem }) => $.set({ pending: false, problem }),
    ClickedReplace: ($) => $.emit(Events.ClickedReplace()),
  },
  view: (h, { pending, problem }) => {
    const { discord, gate, replaceGate } = h.props;
    const { lastDelivery: last, stopped } = discord;
    const Warning = (...words: ReadonlyArray<string>) =>
      h.p
        .class("flex items-start gap-1.5 text-warning-foreground")
        .children(
          Icon(h, "alert", "mt-0.5 shrink-0"),
          h.span.class("min-w-0 wrap-anywhere").children(words.join(" ")),
        );
    return h.div.class("mt-2 flex flex-col gap-2 text-sm").children(
      h.p.class("text-xs text-muted-foreground").children(discordSummary(discord)),
      stopped
        ? Warning(
            "Stopped.",
            last?.detail ?? "Discord refused the webhook.",
            "Paste a new URL, or send a test once it is fixed in Discord.",
          )
        : last === null
          ? h.p.class("text-xs text-muted-foreground").children("Nothing sent yet.")
          : last.ok
            ? h.p
                .class("inline-flex flex-wrap items-center gap-1 text-xs text-muted-foreground")
                .children(
                  Icon(h, "check", "size-3.5 text-success-foreground"),
                  "Last message went through",
                  RelativeTime(h, { key: "sent", props: { at: last.at } }),
                )
            : h.div
                .class("flex flex-col gap-1")
                .children(
                  Warning("Last message failed:", last.detail ?? "Discord gave no reason."),
                  h.p
                    .class("inline-flex gap-1 text-xs text-muted-foreground")
                    .children("Tried", RelativeTime(h, { key: "tried", props: { at: last.at } })),
                ),
      problem === null ? null : ProblemBanner(h, { error: problem }),
      h.div.class("flex flex-wrap items-center gap-2").children(
        GatedButton(h, {
          key: "test",
          props: { label: "Send a test", size: "sm", gate, loading: pending },
          onEmit: { Pressed: () => Message.ClickedTest() },
        }),
        stopped
          ? GatedButton(h, {
              key: "replace",
              props: { label: "Replace URL", size: "sm", gate: replaceGate },
              onEmit: { Pressed: () => Message.ClickedReplace() },
            })
          : null,
      ),
    );
  },
});
