import { Access } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { Pills } from "../ui/FormRows.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { formatDate, ReadClock } from "../ui/RelativeTime.ts";
import { UpdateToken } from "./accountCommands.ts";
import { laterExpiries } from "./agentTokenForm.ts";
import { AccountOrgNodeClient } from "./shared/accountOrgNodeApi.ts";
import { EXPIRIES, Expiry, expiresAtOf } from "./shared/tokenGrantDraft.ts";

const ExtendTokenMessage = UiSchema.TaggedEnum({
  Opened: { token: Access.AgentToken },
  LearnedTime: { now: Schema.DateTimeUtc },
  PickedExpiry: { expiry: Schema.String },
  ClickedExtend: {},
  SucceededExtend: { name: Schema.String },
  FailedExtend: { problem: Problem },
  ClickedClose: {},
});
const Message = ExtendTokenMessage;

const ExtendTokenEvents = UiSchema.TaggedEnum({ Closed: {} });

const ExtendTokenDialogNoDeps = Html.component({
  name: "ExtendTokenDialog",
  props: Schema.Struct({ open: Schema.Boolean, token: Access.AgentToken }),
  model: Schema.Struct({
    token: Schema.NullOr(Access.AgentToken),
    now: Schema.NullOr(Schema.DateTimeUtc),
    choices: Schema.Array(Expiry),
    expiry: Expiry,
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  events: ExtendTokenEvents,
}).make({
  init: () => ({
    token: null,
    now: null,
    choices: [],
    expiry: "never" as const,
    saving: false,
    problem: null,
  }),
  onPropsChange: ({ open, token }, previous) =>
    open && !previous.open ? Message.Opened({ token }) : undefined,
  update: {
    Opened: ($, { token }) =>
      $.set({
        token,
        now: null,
        choices: [],
        expiry: "never",
        saving: false,
        problem: null,
      }).run(ReadClock.make().pipe(Command.map((now) => Message.LearnedTime({ now })))),
    LearnedTime: ($, { now }) => {
      const expiresAt = $.model.token?.expiresAt ?? null;
      const choices = expiresAt === null ? [] : laterExpiries(expiresAt, now);
      return $.evolve({ now, choices, expiry: choices[0] ?? "never" });
    },
    PickedExpiry: ($, { expiry }) => {
      const picked = $.model.choices.find((each) => each === expiry);
      return picked === undefined || $.model.saving
        ? $.model
        : $.evolve({ expiry: picked, problem: null });
    },
    ClickedExtend: ($) => {
      const { token, now, expiry, saving } = $.model;
      if (token === null || now === null || saving) return $.model;
      return $.evolve({ saving: true, problem: null }).run(
        UpdateToken.make({
          params: { tokenId: token.id },
          payload: { expiresAt: expiresAtOf(expiry, now) },
        }).pipe(
          Command.match({
            onSuccess: () => Message.SucceededExtend({ name: token.name }),
            onFailure: (error) => Message.FailedExtend({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    SucceededExtend: ($, { name }) =>
      $.evolve({ saving: false })
        .send(ToastProvider, notice("success", `Extended ${name}`))
        .emit(ExtendTokenEvents.Closed()),
    FailedExtend: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => $.emit(ExtendTokenEvents.Closed()),
  },
  view: (h, model) => {
    const { token, now, choices, expiry, saving, problem } = model;
    const until = now === null ? null : expiresAtOf(expiry, now);
    return Dialog(h, {
      key: "extend",
      open: h.props.open,
      title: `Extend ${token?.name ?? "token"}`,
      dismissible: !saving,
      onClose: Message.ClickedClose(),
      body: () => [
        h.div.class("flex flex-col gap-3").children(
          Pills(h, {
            key: "expiry",
            label: "Expires",
            value: expiry,
            items: EXPIRIES.filter(({ value }) => choices.includes(value)),
            disabled: saving,
            onPick: (picked) => Message.PickedExpiry({ expiry: picked }),
          }),
          h.p
            .class("text-sm text-muted-foreground")
            .children(
              token?.expiresAt == null ? null : `Now it expires ${formatDate(token.expiresAt)}. `,
              until === null
                ? "Extended, it stays active until you revoke it."
                : `Extended, it expires ${formatDate(until)}.`,
            ),
          problem === null ? null : ProblemBanner(h, { error: problem }),
        ),
      ],
      footer: (dialog) => [
        DialogCancel(h, dialog, { disabled: saving }),
        Button(h, {
          variant: "default",
          loading: saving,
          disabled: now === null,
          onPress: Message.ClickedExtend(),
          children: ["Extend"],
        }),
      ],
    });
  },
});

export const ExtendTokenDialog = ExtendTokenDialogNoDeps.pipe(
  Component.provide(UpdateToken.layerLasting.pipe(Layer.provide(AccountOrgNodeClient.layer))),
);
