import { Access, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Component, Subscription, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { ListOrganisations } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { SignOut } from "../api/session.ts";
import { CheckAccess, decisionsOf } from "../api/sharedQueries.ts";
import { Install, InstallApp, InstallWay } from "../browser/installApp.ts";
import { GoTo } from "../navigation/Navigation.ts";
import { OrgTab } from "../navigation/routes.ts";
import { PlainButton } from "../ui/Button.ts";
import { Card } from "../ui/Card.ts";
import { cn } from "../ui/cn.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { Menu, ThemeSwatch } from "../ui/Menu.ts";
import { failureNotice } from "../ui/notices.ts";
import { OrganisationMark } from "../ui/OrganisationMark.ts";
import { Page } from "../ui/Page.ts";
import { PANEL_THEMES, PanelTheme, PanelThemes, PickTheme } from "../ui/panelTheme.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { organisationEntries, pickedOrganisation } from "./organisationChoices.ts";
import { ScopeLabel } from "./SettingsNav.ts";
import { checksIn, openGroups, settingsGroups } from "./settingsPages.ts";
import { Asked, ask, ShellDialogs } from "./ShellDialogs.ts";
import { PresenceLine, Release, ShellStatus } from "./shellStatus.ts";

const HubMessage = UiSchema.TaggedEnum({
  FoundInstall: { way: Schema.NullOr(InstallWay) },
  ReadTheme: { theme: PanelTheme },
  PickedTheme: { value: Schema.String },
  PickedOrganisation: { value: Schema.String },
  ClickedInstall: {},
  ClickedSignOut: {},
  SettledSignOut: {},
  FailedSignOut: { problem: Problem },
});

const CARD = "rounded-xl bg-card ring-1 ring-foreground/10";
const ROW =
  "flex min-h-13 w-full items-center gap-3 px-4 py-2 text-left text-sm font-medium focus-ring-inset active:bg-accent";

const SKELETON = "animate-pulse rounded-md bg-muted motion-reduce:animate-none";

const isTheme = Schema.is(PanelTheme);

const Tile = <M, const C extends View.Children<M>>(h: Html.H<M>, children: C) =>
  h.span
    .class("grid size-8 shrink-0 place-items-center rounded-lg tile-ink [&_svg]:size-4.5")
    .attrs({ "aria-hidden": "true", "data-slot": "tile" })
    .children(children);

/** A phone's list of every setting: the organisation's, the node's and the person's own. */
const SettingsHubNoDeps = Html.component({
  name: "SettingsHub",
  props: Schema.Struct({
    me: Access.Me,
    orgId: Schema.NullOr(Ids.OrgId),
    status: ShellStatus,
  }),
  model: Schema.Struct({
    install: Schema.NullOr(InstallWay),
    theme: PanelTheme,
    leaving: Schema.Boolean,
  }),
  message: HubMessage,
  queries: {
    organisations: { query: ListOrganisations, args: () => ({}) },
    access: {
      query: CheckAccess,
      args: ({ props: { me, orgId } }) => ({
        checks: [
          ...checksIn(settingsGroups(me, orgId)),
          { action: "org.create", targets: {} } as const,
        ],
      }),
    },
  },
}).make({
  init: () => ({ install: null, theme: "obsidian" as const, leaving: false }),
  update: {
    FoundInstall: ($, { way }) => $.evolve({ install: way }),
    ReadTheme: ($, { theme }) => $.evolve({ theme }),
    PickedTheme: ($, { value }) =>
      isTheme(value)
        ? $.evolve({ theme: value }).run(PickTheme.make({ theme: value }).pipe(Command.asNoop))
        : $.model,
    PickedOrganisation: ($, { value }) => {
      const picked = pickedOrganisation(value);
      return picked === null
        ? $.send(ShellDialogs, ask(Asked.NewOrganisation()))
        : $.run(GoTo.make({ to: picked }).pipe(Command.asNoop));
    },
    ClickedInstall: ($) =>
      $.model.install === "ios"
        ? $.send(ShellDialogs, ask(Asked.InstallHelp()))
        : $.run(Install.make().pipe(Command.asNoop)),
    ClickedSignOut: ($) =>
      $.evolve({ leaving: true }).run(
        SignOut.make({}).pipe(
          Command.match({
            onSuccess: () => HubMessage.SettledSignOut(),
            onFailure: (error) => HubMessage.FailedSignOut({ problem: problemOf(error) }),
          }),
        ),
      ),
    SettledSignOut: ($) => $.model,
    FailedSignOut: ($, { problem }) =>
      $.evolve({ leaving: false }).send(
        ToastProvider,
        failureNotice("Could not sign out", problem),
      ),
  },
  subscriptions: () => [
    Subscription.make(
      "install",
      Stream.unwrap(Effect.map(InstallApp, ({ ways }) => ways)).pipe(
        Stream.map((way) => HubMessage.FoundInstall({ way })),
      ),
    ),
    Subscription.make(
      "theme",
      Stream.unwrap(Effect.map(PanelThemes, ({ current }) => current)).pipe(
        Stream.map((theme) => HubMessage.ReadTheme({ theme })),
      ),
    ),
  ],
  view: (h, { install, theme, leaving }) => {
    const { me, orgId, status } = h.props;
    const organisations = retainedQueryValue(h.queries.organisations)?.organisations ?? null;
    const organisation = organisations?.find(({ id }) => id === orgId) ?? null;
    const canCreate = decisionsOf(h.queries.access)?.at(-1)?.status === "allow";
    const every = settingsGroups(me, orgId);
    const open = openGroups(every, h.queries.access);
    const finding = organisations === null && !AsyncResult.isFailure(h.queries.organisations);
    /** Only the organisation's rows wait. The rest shows, but takes no taps: fewer rows would move it. */
    const pending = finding || open === null;
    const groups = pending ? every.filter(({ scope }) => scope !== "org") : open;
    const names = {
      org: organisation?.name ?? null,
      node: status.node,
      you: me.person.username,
    } as const;
    const name = organisation?.name ?? (organisations === null ? "Loading…" : "No organisation");
    const themeRow = h.li.key("theme").children(
      Menu(h, {
        key: "theme",
        props: {
          label: "Theme",
          look: ROW,
          sideOffset: 6,
          popup: "w-48",
          entries: PANEL_THEMES.map(({ value, label }) => ({
            value,
            label,
            mark: { theme: value },
            checked: value === theme,
          })),
        },
        onEmit: { Picked: ({ value }) => HubMessage.PickedTheme({ value }) },
        slots: {
          footer: null,
          trigger: h.span
            .class("contents")
            .children(
              Tile(h, [Icon(h, "palette")]),
              h.span.class("min-w-0 flex-1 truncate").children("Theme"),
              h.span
                .class("flex shrink-0 items-center gap-2 text-sm font-normal text-muted-foreground")
                .children(
                  ThemeSwatch(h, theme),
                  PANEL_THEMES.find(({ value }) => value === theme)?.label,
                ),
              Icon(h, "chevronsUpDown", "text-muted-foreground"),
            ),
        },
      }),
    );
    const installRow =
      install === null
        ? null
        : h.li.key("install").children(
            PlainButton(h)
              .class(ROW)
              .attrs({
                "aria-haspopup": install === "ios" ? "dialog" : undefined,
              })
              .on("click", HubMessage.ClickedInstall())
              .children(
                Tile(h, [Icon(h, "download")]),
                h.span.class("min-w-0 flex-1 truncate").children("Install app"),
              ),
          );
    return Page(h, {
      shell: "phone",
      title: "Settings",
      meta: [me.person.username],
      children: [
        h.div.class("mx-auto flex w-full max-w-184 flex-col gap-6").children(
          organisations?.length === 0 && !canCreate
            ? null
            : Menu(h, {
                key: "organisations",
                props: {
                  label: `Switch organisation, ${name}`,
                  look: cn(ROW, CARD),
                  sideOffset: 6,
                  entries: organisationEntries(organisations ?? [], orgId, canCreate),
                },
                onEmit: { Picked: ({ value }) => HubMessage.PickedOrganisation({ value }) },
                slots: {
                  footer: null,
                  trigger: h.span
                    .class("contents")
                    .children(
                      organisation === null
                        ? h.span
                            .class("grid size-8 shrink-0 place-items-center rounded-lg bg-muted")
                            .children(Icon(h, "building"))
                        : OrganisationMark(h, organisation),
                      h.span
                        .class("min-w-0 flex-1 truncate text-base font-semibold")
                        .children(name),
                      Icon(h, "chevronsUpDown", "text-muted-foreground"),
                    ),
                },
              }),
          pending
            ? h.div
                .key("pending")
                .attrs({ role: "status", "data-slot": "skeleton" })
                .children(
                  h.span.class("sr-only").children("Loading the organisation's settings…"),
                  h.div.class("flex h-6 px-4").children(h.div.class(SKELETON, "h-4 w-28")),
                  Card(h).children(
                    h.div
                      .class("divide-y divide-border/60")
                      .children(
                        OrgTab.literals.map((tab) =>
                          h.div
                            .key(tab)
                            .children(
                              h.div
                                .class("flex min-h-13 items-center gap-3 px-4 py-2")
                                .children(
                                  h.div.class(SKELETON, "size-8 rounded-lg"),
                                  h.div.class(SKELETON, "h-4 w-24"),
                                ),
                            ),
                        ),
                      ),
                  ),
                )
            : null,
          groups.map(({ scope, pages }) =>
            h.section
              .key(scope)
              .attrs({
                "aria-labelledby": h.id(scope),
                "data-scope": scope,
                inert: pending ? "" : undefined,
              })
              .children(
                h.h2
                  .id(h.id(scope))
                  .class(
                    "flex min-w-0 items-baseline gap-1.5 px-4 pb-2 text-xs font-normal text-muted-foreground",
                  )
                  .children(ScopeLabel(h, scope, names[scope])),
                Card(h).children(
                  h.ul.class("divide-y divide-border/60").children(
                    pages.map(({ id, label, icon, to }) =>
                      h.li.key(id).children(
                        Link(h, to)
                          .class(ROW)
                          .children(
                            Tile(h, [Icon(h, icon)]),
                            h.span.class("min-w-0 flex-1 truncate").children(label),
                            id === "node.system" && status.update !== null
                              ? h.span
                                  .class("min-w-0 truncate text-xs text-info-foreground")
                                  .children(`Update to ${status.update}`)
                              : null,
                            Icon(h, "chevronRight", "text-muted-foreground"),
                          ),
                      ),
                    ),
                    scope === "you" ? [themeRow, installRow] : null,
                  ),
                ),
              ),
          ),
          PlainButton(h)
            .key("sign-out")
            .class(cn(ROW, CARD, "text-destructive-foreground disabled:opacity-60"))
            .disabled(leaving || pending)
            .on("click", HubMessage.ClickedSignOut())
            .children(
              h.span
                .class(
                  "grid size-8 shrink-0 place-items-center rounded-lg bg-destructive-surface [&_svg]:size-4.5",
                )
                .children(leaving ? Spinner(h) : Icon(h, "logout")),
              leaving ? "Signing out…" : "Sign out",
            ),
          h.p
            .key("release")
            .class("flex min-w-0 justify-center gap-2 text-xs text-muted-foreground")
            .children(PresenceLine(h, status), Release(h, status)),
        ),
      ],
    });
  },
});

export const SettingsHub = SettingsHubNoDeps.pipe(Component.provide(PickTheme.layer));
