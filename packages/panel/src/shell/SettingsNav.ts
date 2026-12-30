import { Access, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";

import { CheckAccess } from "../api/sharedQueries.ts";
import { LeaveSettings } from "../navigation/Navigation.ts";
import { inSettings, paths, Route } from "../navigation/routes.ts";
import { PlainButton } from "../ui/Button.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { ScrollFade } from "../ui/ScrollFade.ts";
import {
  checksIn,
  openGroups,
  type Scope,
  SCOPES,
  settingsGroups,
  settingsPlace,
} from "./settingsPages.ts";
export const NAV_BUTTON = {
  base: "peer/menu-button group/menu-button relative flex w-full items-center gap-2 overflow-hidden rounded-md p-2 text-left text-sm focus-ring-inset transition-[height,background-color,color] group-has-data-[sidebar=menu-action]/menu-item:pr-8 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground active:bg-sidebar-accent active:text-sidebar-accent-foreground motion-reduce:transition-none pointer-coarse:group-has-data-[sidebar=menu-action]/menu-item:w-[calc(100%-2.75rem)] pointer-coarse:group-has-data-[sidebar=menu-action]/menu-item:pr-2 data-active:bg-sidebar-accent data-active:text-sidebar-accent-foreground data-active:before:pip [&_svg]:size-4 [&_svg]:shrink-0 [&>span:last-child]:truncate",
  default: "h-8 pointer-coarse:h-11",
  large: "h-12",
} as const;

const SettingsNavMessage = UiSchema.TaggedEnum({
  ClickedLeave: {},
  PressedEscape: {},
  Moved: { route: Route },
});

export const ScopeLabel = <M>(h: Html.H<M>, scope: Scope, name: string | null) => [
  h.span
    .key("scope")
    .class("shrink-0 font-semibold", SCOPES[scope].tint)
    .children(SCOPES[scope].label),
  name === null || name === "" ? null : h.span.key("name").class("truncate").children(name),
];

/** Settings in the sidebar's place. Its pages replace each other, so one Back leaves. */
export const SettingsNav = Html.component({
  name: "SettingsNav",
  props: Schema.Struct({
    me: Access.Me,
    orgId: Schema.NullOr(Ids.OrgId),
    organisation: Schema.NullOr(Schema.String),
    node: Schema.NullOr(Schema.String),
    route: Route,
    update: Schema.Boolean,
  }),
  /** The row stays lit while Settings slides away. */
  model: Schema.Struct({ route: Route }),
  message: SettingsNavMessage,
  queries: {
    access: {
      query: CheckAccess,
      args: ({ props: { me, orgId }, model }) =>
        inSettings(model.route) ? { checks: checksIn(settingsGroups(me, orgId)) } : undefined,
    },
  },
}).make({
  init: ($) => ({ route: $.props.route }),
  onPropsChange: ({ route, orgId }, previous) =>
    orgId !== previous.orgId || (route !== previous.route && inSettings(route))
      ? SettingsNavMessage.Moved({ route })
      : undefined,
  update: {
    Moved: ($, { route }) => $.set({ route }),
    ClickedLeave: ($) =>
      $.run(
        LeaveSettings.make({ home: paths.home($.props.orgId), escaped: false }).pipe(
          Command.asNoop,
        ),
      ),
    PressedEscape: ($) =>
      $.run(
        LeaveSettings.make({ home: paths.home($.props.orgId), escaped: true }).pipe(Command.asNoop),
      ),
  },
  subscriptions: ({ props }) =>
    inSettings(props.route)
      ? [
          HtmlSubscription.shortcuts([
            { key: "Escape", whileTyping: true, message: SettingsNavMessage.PressedEscape() },
          ]),
        ]
      : [],
  view: (h, model) => {
    const { me, orgId, organisation, node, update } = h.props;
    const groups = openGroups(settingsGroups(me, orgId), h.queries.access);
    const current = settingsPlace(model.route, me)?.id;
    const names = { org: organisation, node, you: me.person.username } as const;
    return h.div.class("contents").children(
      PlainButton(h)
        .class(
          "group/leave flex h-12 w-full shrink-0 items-center gap-2 rounded-t-xl border-b px-3 text-left focus-ring-inset pointer-coarse:h-14",
        )
        .attrs({ "aria-label": "Leave Settings", "aria-keyshortcuts": "Escape" })
        .on("click", SettingsNavMessage.ClickedLeave())
        .children(
          h.span
            .class(
              "grid size-7 shrink-0 place-items-center rounded-md border bg-card/75 text-muted-foreground transition-colors group-hover/leave:bg-muted group-hover/leave:text-foreground pointer-coarse:size-8",
            )
            .children(
              Icon(
                h,
                "arrowLeft",
                "size-3.75 motion-safe:transition-transform motion-safe:group-hover/leave:-translate-x-0.5",
              ),
            ),
          h.span
            .class("min-w-0 flex-1 truncate text-base font-semibold text-foreground")
            .children("Settings"),
          h.kbd
            .class(
              "pointer-events-none inline-flex h-5 w-fit min-w-5 items-center justify-center gap-1 rounded-sm border bg-transparent px-1.5 font-mono text-2xs font-medium text-muted-foreground select-none pointer-coarse:hidden",
            )
            .attr("data-slot", "kbd")
            .children("Esc"),
        ),
      h.div
        .class("no-scrollbar flex min-h-0 flex-1 flex-col gap-0 overflow-auto p-2")
        .attrs({ "data-slot": "sidebar-content", "data-sidebar": "content" })
        .onMount(ScrollFade())
        .children(
          h.nav
            .class("flex flex-col")
            .attr("aria-label", "Settings")
            .children(
              groups === null && inSettings(h.props.route)
                ? h.div
                    .key("pending")
                    .class("grid place-items-center py-6 text-muted-foreground")
                    .attrs({ "data-awaited": "", "data-under-bar": "" })
                    .children(Spinner(h))
                : null,
              (groups ?? []).map(({ scope, pages }) =>
                h.section
                  .key(scope)
                  .class("not-first:mt-3 not-first:border-t not-first:pt-3")
                  .attr("aria-label", SCOPES[scope].label)
                  .children(
                    h.p
                      .class(
                        "flex items-baseline gap-1.5 px-2 pt-1 pb-1.5 text-xs text-muted-foreground",
                      )
                      .children(ScopeLabel(h, scope, names[scope])),
                    h.ul
                      .class("flex w-full min-w-0 flex-col gap-0.5")
                      .attr("data-sidebar", "menu")
                      .children(
                        pages.map(({ id, label, icon, to }) => {
                          const active = id === current;
                          return h.li
                            .key(id)
                            .class("group/menu-item relative scroll-my-8")
                            .attr("data-sidebar", "menu-item")
                            .children(
                              Link(h, to, "replace")
                                .class(
                                  NAV_BUTTON.base,
                                  NAV_BUTTON.default,
                                  "data-active:font-medium [&>svg]:text-muted-foreground hover:[&>svg]:text-current data-active:[&>svg]:text-current",
                                )
                                .attrs({
                                  "data-slot": "sidebar-menu-button",
                                  "data-sidebar": "menu-button",
                                  "data-active": active ? "" : undefined,
                                  "aria-current": active ? "page" : undefined,
                                })
                                .children(
                                  Icon(h, icon),
                                  h.span.class("min-w-0 flex-1 truncate").children(label),
                                  id === "node.system" && update
                                    ? h.span
                                        .class("text-xs font-medium text-info-foreground")
                                        .children("update")
                                    : null,
                                ),
                            );
                        }),
                      ),
                  ),
              ),
            ),
        ),
    );
  },
});
