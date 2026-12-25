import { Access, Pairings } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetMe } from "../api/session.ts";
import { paths } from "../navigation/routes.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Card } from "../ui/Card.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { FormField } from "../ui/FormField.ts";
import { Link } from "../ui/Link.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { Viewport } from "../ui/Viewport.ts";
import { PreviewPairing } from "./accountCommands.ts";
import { AgentTokenDialog } from "./AgentTokenDialog.ts";
import { TokenRequest } from "./agentTokenForm.ts";
import { AccountOrgNodeClient } from "./shared/accountOrgNodeApi.ts";
import { CopyFrame } from "./shared/CopyFrame.ts";
import { GrantDirectoryLive, GrantDirectoryReader } from "./shared/GrantDirectoryReader.ts";
import { TEXT_LINK } from "./shared/linkLooks.ts";
import { panelOrigin } from "./shared/panelOrigin.ts";
import { ScopedPage } from "./shared/ScopedPage.ts";

const MAX_CODE = 32;

const AgentPairingMessage = UiSchema.TaggedEnum({
  UpdatedCode: { code: Schema.String },
  SubmittedCode: {},
  FoundRequest: { code: Schema.String, preview: Pairings.PairingPreview },
  FailedPreview: { problem: Problem },
  ClosedRequest: {},
  ApprovedRequest: { token: Access.AgentToken },
});
const Message = AgentPairingMessage;

const unusable = {
  title: "This code does not work",
  detail: "It may be mistyped, expired or already used. Run the command again for a new one.",
};

/** The code is typed, so a link alone cannot lead someone into approving a stranger's agent. */
const AgentPairingScreenNoDeps = Html.component({
  name: "AgentPairingScreen",
  model: Schema.Struct({
    code: Schema.String,
    finding: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    request: Schema.NullOr(TokenRequest),
    approved: Schema.NullOr(Access.AgentToken),
  }),
  message: Message,
  queries: { me: { query: GetMe, args: () => ({}) } },
  reads: { viewport: Viewport },
}).make({
  init: () => ({ code: "", finding: false, problem: null, request: null, approved: null }),
  update: {
    UpdatedCode: ($, { code }) =>
      $.model.finding ? $.model : $.evolve({ code: code.slice(0, MAX_CODE), problem: null }),
    SubmittedCode: ($) => {
      const code = $.model.code.trim();
      if ($.model.finding || Str.isEmpty(code)) return $.model;
      return $.evolve({ finding: true, problem: null }).run(
        PreviewPairing.make({ payload: { code } }).pipe(
          Command.match({
            onSuccess: (preview) => Message.FoundRequest({ code, preview }),
            onFailure: (error) => Message.FailedPreview({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    FoundRequest: ($, { code, preview }) =>
      $.evolve({ finding: false, request: TokenRequest.Pair({ code, preview }) }),
    FailedPreview: ($, { problem }) =>
      $.evolve({
        finding: false,
        problem: problem.status === 404 ? { ...problem, ...unusable } : problem,
      }),
    ClosedRequest: ($) => $.evolve({ request: null }),
    ApprovedRequest: ($, { token }) => $.evolve({ code: "", request: null, approved: token }),
  },
  view: (h, { code, finding, problem, request, approved }) =>
    ScopedPage(h, {
      scope: "you",
      owner: retainedQueryValue(h.queries.me)?.person.username ?? null,
      phoneMeta: "Account",
      shell: h.reads.viewport.shell,
      title: "Connect an agent",
      up: { to: paths.account, label: "Account" },
      width: "form",
      children: [
        approved === null
          ? Card(h)
              .key("code")
              .children(
                h.div.class("flex flex-col gap-5 p-4").children(
                  h.div.class("flex flex-col gap-1.5").children(
                    h.p.class("text-sm").children("Run this command on the agent’s machine."),
                    CopyFrame(h, {
                      key: "command",
                      text: `alloco mcp setup --url ${panelOrigin()}`,
                      what: "Command",
                    }),
                  ),
                  h.form
                    .class("flex flex-col gap-3")
                    .on("submit", Message.SubmittedCode(), { preventDefault: true })
                    .children(
                      FormField(h, {
                        key: "code",
                        label: "Code from the terminal",
                        value: code,
                        placeholder: "XXXX-XXXX",
                        maxLength: MAX_CODE,
                        mono: true,
                        disabled: finding,
                        className: "max-w-60 phone:max-w-none",
                        inputClass: "tracking-widest uppercase placeholder:normal-case",
                        onUpdate: (next) => Message.UpdatedCode({ code: next }),
                      }),
                      problem === null ? null : ProblemBanner(h, { error: problem }),
                      Button(h, {
                        type: "submit",
                        variant: "brand",
                        className: "self-start",
                        loading: finding,
                        disabled: Str.isEmpty(code.trim()),
                        children: ["Continue"],
                      }),
                    ),
                ),
              )
          : EmptyState(h, {
              icon: "key",
              title: `${approved.name} is approved`,
              description: "Return to the terminal to finish setup. There is nothing to copy.",
              className: "py-16",
              action: [
                Link(h, paths.token(approved.id)).class(TEXT_LINK).children("See its token"),
              ],
            }),
        GrantDirectoryReader(h, {
          key: "directory",
          view: (directory) =>
            AgentTokenDialog(h, {
              key: "approve",
              props: { request, directory },
              onEmit: {
                Closed: () => Message.ClosedRequest(),
                Paired: ({ token }) => Message.ApprovedRequest({ token }),
              },
            }),
        }),
      ],
    }),
});

export const AgentPairingScreen = AgentPairingScreenNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GrantDirectoryLive, PreviewPairing.layerLasting).pipe(
      Layer.provide(AccountOrgNodeClient.layer),
    ),
  ),
);
