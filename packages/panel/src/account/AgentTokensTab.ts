import { Access } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GoTo } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { Badge } from "../ui/Badge.ts";
import { Button } from "../ui/Button.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { formatRelative, isPast, nowStream } from "../ui/RelativeTime.ts";
import {
  nextSort,
  Sort,
  SortedTable,
  sortedRows,
  TABLE_ACTIONS,
  TABLE_CELL,
  TABLE_ROW,
} from "../ui/SortedTable.ts";
import { RevokeToken } from "./accountCommands.ts";
import { AgentTokenDialog } from "./AgentTokenDialog.ts";
import { TokenRequest } from "./agentTokenForm.ts";
import { AccountOrgNodeClient, ListTokens } from "./shared/accountOrgNodeApi.ts";
import type { GrantDirectory } from "./shared/grantDirectory.ts";
import { GrantDirectoryLive, GrantDirectoryReader } from "./shared/GrantDirectoryReader.ts";
import { GrantSummary } from "./shared/GrantSummary.ts";
import { ReadState } from "./shared/ReadState.ts";
import { RowMenu } from "./shared/RowMenu.ts";
import { TitledGroup } from "./shared/TitledGroup.ts";

const AgentTokensMessage = UiSchema.TaggedEnum({
  Ticked: { now: Schema.DateTimeUtc },
  ClickedNew: {},
  ClickedConnect: {},
  ClickedEdit: { token: Access.AgentToken },
  ClickedRevoke: { token: Access.AgentToken },
  ConfirmedRevoke: {},
  SucceededRevoke: { name: Schema.String },
  FailedRevoke: { problem: Problem },
  ClosedDialog: {},
  ClickedSort: { by: Schema.String },
  ClickedRetry: {},
});
const Message = AgentTokensMessage;
type Message = typeof Message.Type;

export const isLiveToken = (token: Access.AgentToken, now: DateTime.Utc | null) =>
  token.revokedAt === null && !isPast(token.expiresAt, now);

const millis = (at: DateTime.Utc | null) => (at === null ? null : DateTime.toEpochMillis(at));

const SORTS = {
  name: (token: Access.AgentToken) => token.name,
  used: (token: Access.AgentToken) => millis(token.lastUsedAt),
  expires: (token: Access.AgentToken) => millis(token.expiresAt),
};

const COLUMNS = [
  { id: "name", label: "Name", sorts: true, className: "w-1/4" },
  { id: "permissions", label: "Permissions" },
  { id: "used", label: "Last used", sorts: true, className: "w-28" },
  { id: "expires", label: "Expires", sorts: true, className: "w-28" },
  { id: "actions", label: "Actions", hidden: true, className: "w-24" },
] as const;

const TokenRow = (
  h: Html.H<Message>,
  token: Access.AgentToken,
  directory: GrantDirectory,
  now: DateTime.Utc | null,
) => {
  const live = isLiveToken(token, now);
  const said = (at: DateTime.Utc) =>
    h.time
      .attr("datetime", DateTime.formatIso(at))
      .children(now === null ? "…" : formatRelative(at, now));
  return h.tr
    .key(token.id)
    .class(TABLE_ROW, !live && "text-muted-foreground")
    .attr("data-token-row", token.id)
    .children(
      h.td.class(TABLE_CELL, "font-medium").children(
        Link(h, paths.token(token.id))
          .class(
            "flex min-w-0 items-center gap-2 outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset",
          )
          .children(
            Icon(h, "key", "size-3.5 text-muted-foreground"),
            h.span.class("truncate").children(token.name),
          ),
      ),
      h.td.class(TABLE_CELL).children(GrantSummary(h, directory, token)),
      h.td
        .class(TABLE_CELL, "text-xs text-muted-foreground tabular-nums")
        .children(
          token.lastUsedAt === null
            ? "Never used"
            : h.span.children(
                h.span.class("@2xl/group:sr-only").children("Used "),
                said(token.lastUsedAt),
              ),
        ),
      h.td
        .class(TABLE_CELL, "text-xs whitespace-nowrap text-muted-foreground tabular-nums")
        .children(
          h.span.class("@2xl/group:sr-only").children("Expires "),
          token.expiresAt === null ? "never" : said(token.expiresAt),
        ),
      h.td.class(TABLE_ACTIONS).children(
        h.div.class("relative z-1 inline-flex items-center gap-2").children(
          live
            ? null
            : Badge(h, { variant: "secondary" }).children(
                token.revokedAt === null ? "Expired" : "Revoked",
              ),
          token.revokedAt === null
            ? RowMenu(h, {
                key: `actions:${token.id}`,
                label: `Actions for ${token.name}`,
                entries: [
                  ...(live ? [{ value: "edit", label: "Edit", icon: "edit" } as const] : []),
                  { value: "revoke", label: "Revoke…", icon: "trash", danger: true },
                ],
                onPick: (value) =>
                  value === "edit"
                    ? Message.ClickedEdit({ token })
                    : Message.ClickedRevoke({ token }),
              })
            : null,
        ),
      ),
    );
};

const AgentTokensTabNoDeps = Html.component({
  name: "AgentTokensTab",
  model: Schema.Struct({
    now: Schema.NullOr(Schema.DateTimeUtc),
    request: Schema.NullOr(TokenRequest),
    revoking: Schema.NullOr(Access.AgentToken),
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    sort: Sort,
  }),
  message: Message,
  queries: { tokens: { query: ListTokens, args: () => ({}) } },
}).make({
  init: () => ({
    now: null,
    request: null,
    revoking: null,
    pending: false,
    problem: null,
    sort: null,
  }),
  update: {
    Ticked: ($, { now }) => $.evolve({ now }),
    ClickedConnect: ($) => $.run(GoTo.make({ to: paths.pairing }).pipe(Command.asNoop)),
    ClickedNew: ($) => $.evolve({ request: TokenRequest.Mint() }),
    ClickedEdit: ($, { token }) => $.evolve({ request: TokenRequest.Edit({ token }) }),
    ClickedRevoke: ($, { token }) => $.evolve({ revoking: token, problem: null }),
    ConfirmedRevoke: ($) => {
      const { revoking, pending } = $.model;
      if (revoking === null || pending) return $.model;
      return $.evolve({ pending: true, problem: null }).run(
        RevokeToken.make({ params: { tokenId: revoking.id } }).pipe(
          Command.match({
            onSuccess: () => Message.SucceededRevoke({ name: revoking.name }),
            onFailure: (error) => Message.FailedRevoke({ problem: problemOf(error) }),
          }),
        ),
      );
    },
    SucceededRevoke: ($, { name }) =>
      $.evolve({ pending: false, revoking: null }).send(
        ToastProvider,
        notice("success", `${name} revoked`),
      ),
    FailedRevoke: ($, { problem }) => $.evolve({ pending: false, problem }),
    ClosedDialog: ($) => $.evolve({ request: null, revoking: null, problem: null }),
    ClickedSort: ($, { by }) => $.evolve({ sort: (sort) => nextSort(sort, by) }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  subscriptions: () => [nowStream((now) => Message.Ticked({ now }))],
  view: (h, model) => {
    const count = retainedQueryValue(h.queries.tokens)?.tokens.length;
    return GrantDirectoryReader(h, {
      key: "directory",
      view: (directory) =>
        TitledGroup(h, {
          id: h.id("tokens"),
          icon: "bot",
          title: "Agent tokens",
          count: count === undefined ? undefined : `${count}`,
          actions: [
            Button(h, {
              onPress: Message.ClickedConnect(),
              children: [
                Icon(h, "plug", "@max-md/group:hidden"),
                h.span.children(
                  "Connect",
                  h.span.class("@max-md/group:sr-only").children(" agent"),
                ),
              ],
            }),
            Button(h, {
              onPress: Message.ClickedNew(),
              children: [
                Icon(h, "plus", "@max-md/group:hidden"),
                h.span.children("New", h.span.class("@max-md/group:sr-only").children(" token")),
              ],
            }),
          ],
          children: ReadState(h, {
            result: h.queries.tokens,
            what: "your agent tokens",
            className: "p-4",
            onRetry: Message.ClickedRetry(),
            children: ({ tokens }) => [
              tokens.length === 0
                ? EmptyState(h, {
                    icon: "key",
                    title: "No agent tokens yet",
                    description: "Choose what the CLI, MCP or a script can access.",
                  })
                : SortedTable(h, {
                    label: "Agent tokens",
                    columns: COLUMNS,
                    sort: model.sort,
                    ...(tokens.length > 1
                      ? { onSort: (by: string) => Message.ClickedSort({ by }) }
                      : {}),
                    rows: sortedRows(tokens, model.sort, SORTS).map((token) =>
                      TokenRow(h, token, directory, model.now),
                    ),
                  }),
            ],
          }),
          dialogs: [
            AgentTokenDialog(h, {
              key: "token",
              props: { request: model.request, directory },
              onEmit: {
                Closed: () => Message.ClosedDialog(),
                Paired: () => Message.ClosedDialog(),
              },
            }),
            ConfirmDialog(h, {
              key: "revoke",
              props: {
                open: model.revoking !== null,
                title: `Revoke ${model.revoking?.name ?? "token"}?`,
                description:
                  "Clients using this token lose access immediately. This cannot be undone.",
                confirmLabel: "Revoke token",
                pending: model.pending,
                problem: model.problem,
              },
              onEmit: {
                Confirmed: () => Message.ConfirmedRevoke(),
                Closed: () => Message.ClosedDialog(),
              },
            }),
          ],
        }),
    });
  },
});

export const AgentTokensTab = AgentTokensTabNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      GoTo.layer,
      GrantDirectoryLive,
      ListTokens.layerLive,
      RevokeToken.layerLasting,
    ).pipe(Layer.provide(AccountOrgNodeClient.layer)),
  ),
);
