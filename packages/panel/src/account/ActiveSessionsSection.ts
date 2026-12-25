import { Access } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { SignOut } from "../api/session.ts";
import { StatusDot } from "../ui/Badge.ts";
import { Button } from "../ui/Button.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { Icon } from "../ui/Icons.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { RevokeSession } from "./accountCommands.ts";
import { AccountOrgNodeClient, ListSessions } from "./shared/accountOrgNodeApi.ts";
import { ReadState } from "./shared/ReadState.ts";
import { type Device, parseUserAgent } from "./shared/sessionDevice.ts";
import { TitledGroup } from "./shared/TitledGroup.ts";

const ActiveSessionsMessage = UiSchema.TaggedEnum({
  ClickedSignOut: { session: Access.Session },
  SucceededSignOut: { session: Access.Session },
  FailedSignOut: { session: Access.Session, problem: Problem },
  ClickedRetry: {},
});
const Message = ActiveSessionsMessage;
type Message = typeof Message.Type;

const DeviceIcon = <M>(h: Html.H<M>, device: Device) => {
  if (device === "desktop") return Icon(h, "monitor");
  if (device === "mobile") return Icon(h, "smartphone");
  return Icon(h, device === "cli" ? "terminal" : "globe");
};

const SessionRow = (h: Html.H<Message>, session: Access.Session, leaving: boolean) => {
  const { label, device } = parseUserAgent(session.userAgent);
  const seenSince = !session.current && !Equal.equals(session.lastSeenAt, session.createdAt);
  return h.li
    .key(session.id)
    .class("flex items-center gap-3 px-4 py-2.5")
    .children(
      h.span
        .class(
          "grid size-9 shrink-0 place-items-center rounded-lg bg-muted/50 text-muted-foreground",
        )
        .children(DeviceIcon(h, device)),
      h.div
        .class(
          "flex min-w-0 flex-1 flex-col items-start gap-0.5 @2xl/group:grid @2xl/group:grid-cols-2 @2xl/group:items-center @2xl/group:gap-x-4",
        )
        .children(
          h.p.class("max-w-full text-sm font-semibold wrap-break-word").children(label),
          h.p
            .class(
              "flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground @2xl/group:col-start-1 @2xl/group:row-start-2",
            )
            .children(
              session.current
                ? h.span
                    .class("inline-flex items-center gap-1.5 font-medium text-success-foreground")
                    .children(StatusDot(h, "ok"), "Current")
                : null,
              seenSince
                ? h.span.children(
                    "Last active ",
                    RelativeTime(h, {
                      key: `seen:${session.id}`,
                      props: { at: session.lastSeenAt },
                    }),
                  )
                : null,
              h.span.children(
                "Signed in ",
                RelativeTime(h, { key: `created:${session.id}`, props: { at: session.createdAt } }),
              ),
            ),
          session.ip === null
            ? null
            : h.div
                .class(
                  "max-w-full min-w-0 text-xs text-muted-foreground @2xl/group:col-start-2 @2xl/group:row-span-2 @2xl/group:row-start-1",
                )
                .children(
                  CopyValue(h, {
                    key: `ip:${session.id}`,
                    props: { text: session.ip, what: "IP address" },
                  }),
                ),
        ),
      Button(h, {
        size: "sm",
        loading: leaving,
        label: session.current ? "Sign out of this session" : `Sign out ${label}`,
        onPress: Message.ClickedSignOut({ session }),
        children: ["Sign out"],
      }),
    );
};

export const ActiveSessionsSectionNoDeps = Html.component({
  name: "ActiveSessionsSection",
  model: Schema.Struct({ leaving: Schema.Array(Access.Session.fields.id) }),
  message: Message,
  queries: { sessions: { query: ListSessions, args: () => ({}) } },
}).make({
  init: () => ({ leaving: [] }),
  update: {
    ClickedSignOut: ($, { session }) => {
      if ($.model.leaving.includes(session.id)) return $.model;
      const settled = {
        onSuccess: () => Message.SucceededSignOut({ session }),
        onFailure: (error: unknown) =>
          Message.FailedSignOut({ session, problem: problemOf(error) }),
      };
      const next = $.evolve({ leaving: (leaving) => [...leaving, session.id] });
      return session.current
        ? next.run(SignOut.make({}).pipe(Command.match(settled)))
        : next.run(
            RevokeSession.make({ params: { sessionId: session.id } }).pipe(Command.match(settled)),
          );
    },
    SucceededSignOut: ($, { session }) => {
      const next = $.evolve({
        leaving: (leaving) => leaving.filter((id) => id !== session.id),
      });
      return session.current
        ? next
        : next.send(ToastProvider, notice("success", "Session signed out"));
    },
    FailedSignOut: ($, { session, problem }) =>
      $.evolve({ leaving: (leaving) => leaving.filter((id) => id !== session.id) }).send(
        ToastProvider,
        failureNotice("Could not sign out the session", problem),
      ),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, { leaving }) => {
    const count = retainedQueryValue(h.queries.sessions)?.sessions.length;
    return TitledGroup(h, {
      id: h.id("sessions"),
      icon: "eye",
      title: "Sessions",
      count: count === undefined ? undefined : `${count}`,
      children: ReadState(h, {
        result: h.queries.sessions,
        what: "your sessions",
        className: "p-4",
        onRetry: Message.ClickedRetry(),
        children: ({ sessions }) => [
          h.ul
            .class("divide-y")
            .children(
              sessions
                .toSorted((a, b) => Number(b.current) - Number(a.current))
                .map((session) => SessionRow(h, session, leaving.includes(session.id))),
            ),
        ],
      }),
    });
  },
});

export const ActiveSessionsSection = ActiveSessionsSectionNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(ListSessions.layerLive, RevokeSession.layerLasting).pipe(
      Layer.provide(AccountOrgNodeClient.layer),
    ),
  ),
);
