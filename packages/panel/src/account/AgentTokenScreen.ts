import { Access, Ids, TokenExtension } from "@alloco/contract";
import type * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetMe } from "../api/session.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { Badge } from "../ui/Badge.ts";
import { Button } from "../ui/Button.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { ValueRow, WideRow } from "../ui/FormRows.ts";
import { Icon, type IconName } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { nowStream, RelativeTime } from "../ui/RelativeTime.ts";
import { Viewport } from "../ui/Viewport.ts";
import { RevokeToken } from "./accountCommands.ts";
import { AgentTokenDialog } from "./AgentTokenDialog.ts";
import { TokenRequest } from "./agentTokenForm.ts";
import { isLiveToken } from "./AgentTokensTab.ts";
import { ExtendTokenDialog } from "./ExtendTokenDialog.ts";
import { AccountOrgNodeClient, ListTokens } from "./shared/accountOrgNodeApi.ts";
import type { GrantDirectory } from "./shared/grantDirectory.ts";
import { GrantDirectoryLive, GrantDirectoryReader } from "./shared/GrantDirectoryReader.ts";
import { GrantList } from "./shared/GrantSummary.ts";
import { IdRow } from "./shared/IdRow.ts";
import { TEXT_LINK } from "./shared/linkLooks.ts";
import { PageQuery, queryStream } from "./shared/pageAddress.ts";
import { ReadState } from "./shared/ReadState.ts";
import { ScopedPage } from "./shared/ScopedPage.ts";
import { TitledGroup } from "./shared/TitledGroup.ts";
import { TokenExtensionReview } from "./TokenExtensionReview.ts";

const AgentTokenScreenMessage = UiSchema.TaggedEnum({
  LearnedQuery: { query: PageQuery },
  Ticked: { now: Schema.DateTimeUtc },
  ClickedEdit: { token: Access.AgentToken },
  ClickedExtend: {},
  ClickedRevoke: {},
  ConfirmedRevoke: { token: Access.AgentToken },
  SucceededRevoke: { name: Schema.String },
  FailedRevoke: { problem: Problem },
  ClosedDialog: {},
  FinishedExtension: {},
  ClickedRetry: {},
});
const Message = AgentTokenScreenMessage;
type Message = typeof Message.Type;

const UP = { to: paths.account, label: "Account" };

const Unavailable = <M>(h: Html.H<M>, icon: IconName, title: string, description: string) =>
  EmptyState(h, {
    icon,
    title,
    description,
    className: "py-16",
    action: [Link(h, paths.account).class(TEXT_LINK).children("Go to your tokens")],
  });

const TokenCard = (
  h: Html.H<Message>,
  options: {
    readonly token: Access.AgentToken;
    readonly directory: GrantDirectory;
    readonly now: DateTime.Utc | null;
  },
) => {
  const { token, directory, now } = options;
  const live = isLiveToken(token, now);
  return TitledGroup(h, {
    id: h.id("token"),
    icon: "bot",
    title: "Agent token",
    actions: [
      live
        ? Button(h, {
            onPress: Message.ClickedEdit({ token }),
            children: [Icon(h, "edit"), "Edit"],
          })
        : Badge(h, { variant: "secondary" }).children(
            token.revokedAt === null ? "Expired" : "Revoked",
          ),
      token.revokedAt === null
        ? Button(h, {
            variant: "destructive",
            onPress: Message.ClickedRevoke(),
            children: [Icon(h, "trash"), "Revoke"],
          })
        : null,
    ],
    children: [
      ValueRow(h, {
        key: "created",
        label: "Created",
        children: [RelativeTime(h, { key: "created", props: { at: token.createdAt } })],
      }),
      ValueRow(h, {
        key: "used",
        label: "Last used",
        children: [
          token.lastUsedAt === null
            ? "Never used"
            : RelativeTime(h, { key: "used", props: { at: token.lastUsedAt } }),
        ],
      }),
      ValueRow(h, {
        key: "expires",
        label: "Expires",
        children: [
          token.expiresAt === null
            ? "Never"
            : RelativeTime(h, { key: "expires", props: { at: token.expiresAt } }),
          live && token.expiresAt !== null
            ? Button(h, { size: "sm", onPress: Message.ClickedExtend(), children: ["Extend"] })
            : null,
        ],
      }),
      WideRow(h, {
        key: "permissions",
        children: [
          h.h3.class("text-sm font-medium").children("Permissions"),
          GrantList(h, directory, token),
        ],
      }),
    ],
  });
};

const AgentTokenScreenNoDeps = Html.component({
  name: "AgentTokenScreen",
  props: Schema.Struct({ tokenId: Ids.TokenId }),
  model: Schema.Struct({
    query: Schema.NullOr(PageQuery),
    now: Schema.NullOr(Schema.DateTimeUtc),
    request: Schema.NullOr(TokenRequest),
    asking: Schema.NullOr(Schema.Literals(["extend", "revoke"])),
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  reads: { viewport: Viewport },
  queries: {
    tokens: { query: ListTokens, args: () => ({}) },
    me: { query: GetMe, args: () => ({}) },
  },
}).make({
  init: () => ({
    query: null,
    now: null,
    request: null,
    asking: null,
    pending: false,
    problem: null,
  }),
  update: {
    LearnedQuery: ($, { query }) => $.evolve({ query }),
    Ticked: ($, { now }) => $.evolve({ now }),
    ClickedEdit: ($, { token }) => $.evolve({ request: TokenRequest.Edit({ token }) }),
    ClickedExtend: ($) => $.evolve({ asking: "extend" }),
    ClickedRevoke: ($) => $.evolve({ asking: "revoke", problem: null }),
    ConfirmedRevoke: ($, { token }) =>
      $.model.pending
        ? $.model
        : $.evolve({ pending: true, problem: null }).run(
            RevokeToken.make({ params: { tokenId: token.id } }).pipe(
              Command.match({
                onSuccess: () => Message.SucceededRevoke({ name: token.name }),
                onFailure: (error) => Message.FailedRevoke({ problem: problemOf(error) }),
              }),
            ),
          ),
    SucceededRevoke: ($, { name }) =>
      $.evolve({ pending: false, asking: null })
        .send(ToastProvider, notice("success", `${name} revoked`))
        .run(OpenPath.make({ to: paths.account, replace: true }).pipe(Command.asNoop)),
    FailedRevoke: ($, { problem }) => $.evolve({ pending: false, problem }),
    ClosedDialog: ($) => $.evolve({ request: null, asking: null, problem: null }),
    FinishedExtension: ($) =>
      $.run(
        OpenPath.make({ to: paths.token($.props.tokenId), replace: true }).pipe(Command.asNoop),
      ),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  subscriptions: () => [
    nowStream((now) => Message.Ticked({ now })),
    queryStream((query) => Message.LearnedQuery({ query })),
  ],
  view: (h, model) => {
    const { tokenId } = h.props;
    const { query, now } = model;
    const token = retainedQueryValue(h.queries.tokens)?.tokens.find(({ id }) => id === tokenId);
    const asked = query !== null && new URLSearchParams(query.search).has("add");
    const extension = asked ? TokenExtension.parse(paths.token(tokenId), query.search) : undefined;
    return ScopedPage(h, {
      scope: "you",
      owner: retainedQueryValue(h.queries.me)?.person.username ?? null,
      id: token === undefined ? undefined : { text: token.id, what: "Token ID" },
      phoneMeta: "Agent token",
      shell: h.reads.viewport.shell,
      title: token?.name ?? "Agent token",
      up: UP,
      width: "form",
      children: [
        h.div.class("contents").children(
          ReadState(h, {
            result: h.queries.tokens,
            what: "your agent tokens",
            onRetry: Message.ClickedRetry(),
            children: () => {
              if (asked && extension === undefined)
                return [
                  Unavailable(
                    h,
                    "alert",
                    "This permission link is not valid",
                    "Ask the sender for a new one.",
                  ),
                ];
              if (token === undefined)
                return [
                  Unavailable(
                    h,
                    "key",
                    "Token not found",
                    "It is not one of your tokens. Sign in as its owner to update it.",
                  ),
                ];
              if (extension !== undefined && !isLiveToken(token, now))
                return [
                  Unavailable(
                    h,
                    "key",
                    `${token.name} is no longer active`,
                    "It was revoked or has expired, so nothing can be added.",
                  ),
                ];
              if (extension !== undefined && token.followsOwner)
                return [
                  Unavailable(
                    h,
                    "key",
                    `${token.name} already has your access`,
                    "It follows your account, so there is nothing to add.",
                  ),
                ];
              return [
                GrantDirectoryReader(h, {
                  key: "directory",
                  view: (directory) =>
                    h.div.class("contents").children(
                      extension === undefined
                        ? h.div
                            .key("card")
                            .class("contents")
                            .children(
                              TokenCard(h, { token, directory, now }),
                              AgentTokenDialog(h, {
                                key: "edit",
                                props: { request: model.request, directory },
                                onEmit: {
                                  Closed: () => Message.ClosedDialog(),
                                  Paired: () => Message.ClosedDialog(),
                                },
                              }),
                            )
                        : TokenExtensionReview(h, {
                            key: `extension:${query?.search ?? ""}`,
                            props: {
                              token,
                              owner: retainedQueryValue(h.queries.me)?.person.username ?? "you",
                              add: extension.add,
                              reason: extension.reason,
                              directory,
                            },
                            onEmit: { Finished: () => Message.FinishedExtension() },
                          }),
                    ),
                }),
                ExtendTokenDialog(h, {
                  key: "extend",
                  props: { open: model.asking === "extend", token },
                  onEmit: { Closed: () => Message.ClosedDialog() },
                }),
                ConfirmDialog(h, {
                  key: "revoke",
                  props: {
                    open: model.asking === "revoke",
                    title: `Revoke ${token.name}?`,
                    description:
                      "Clients using this token lose access immediately. This cannot be undone.",
                    confirmLabel: "Revoke token",
                    pending: model.pending,
                    problem: model.problem,
                  },
                  onEmit: {
                    Confirmed: () => Message.ConfirmedRevoke({ token }),
                    Closed: () => Message.ClosedDialog(),
                  },
                }),
              ];
            },
          }),
        ),
        token === undefined
          ? null
          : IdRow(h, { shell: h.reads.viewport.shell, id: { text: token.id, what: "Token ID" } }),
      ],
    });
  },
});

export const AgentTokenScreen = AgentTokenScreenNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      GrantDirectoryLive,
      ListTokens.layerLive,
      RevokeToken.layerLasting,
      OpenPath.layer,
    ).pipe(Layer.provide(AccountOrgNodeClient.layer)),
  ),
);
