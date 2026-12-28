import { type Catalog, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetFleet } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GoTo } from "../navigation/Navigation.ts";
import { paths, Route } from "../navigation/routes.ts";
import { needsAttention } from "../server/unitView.ts";
import { PlainButton } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Dialog } from "../ui/Dialog.ts";
import { FilterField } from "../ui/FilterField.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { UnitTile } from "../ui/recipeIcons.ts";
import { StatePill } from "../ui/UnitState.ts";
import { ShellDialogs, ShellDialogsMessage } from "./ShellDialogs.ts";

const ServerJumpMessage = UiSchema.TaggedEnum({
  Opened: {},
  UpdatedQuery: { query: Schema.String },
  PressedEnter: {},
  ClickedServer: {},
  ClickedSearchAll: {},
  ClickedRetry: {},
  RequestedClose: {},
  Closed: {},
});

const ServerJumpEvents = UiSchema.TaggedEnum({ Closed: {}, SearchedAll: {} });

/** A phone's way to another server of the organisation, on the same section where it can. */
export const ServerJump = Html.component({
  name: "ServerJump",
  props: Schema.Struct({ open: Schema.Boolean, orgId: Ids.OrgId, route: Route }),
  model: Schema.Struct({
    query: Schema.String,
    shown: Schema.Boolean,
  }),
  message: ServerJumpMessage,
  events: ServerJumpEvents,
  queries: {
    fleet: {
      query: GetFleet,
      args: ({ props: { orgId }, model }) => (model.shown ? { params: { orgId } } : undefined),
    },
  },
}).make({
  init: ($) => ({ query: "", shown: $.props.open }),
  onPropsChange: ({ open }, previous) =>
    open && !previous.open ? ServerJumpMessage.Opened() : undefined,
  update: {
    Opened: () => ({ query: "", shown: true }),
    UpdatedQuery: ($, { query }) => $.evolve({ query }),
    PressedEnter: ($) => {
      const { route, orgId } = $.props;
      const [first] = rowsOf($.queries, $.model.query);
      if (first === undefined) return $.model;
      const next = $.set($.model)
        .emit(ServerJumpEvents.Closed())
        .send(ShellDialogs, ShellDialogsMessage.Closed());
      return route._tag === "Server" && route.unitId === first.unit.id
        ? next
        : next.run(
            GoTo.make({
              to: paths.server(
                first.unit.id,
                route._tag === "Server" ? route.tab : "overview",
                orgId,
              ),
            }).pipe(Command.asNoop),
          );
    },
    ClickedServer: ($) =>
      $.emit(ServerJumpEvents.Closed()).send(ShellDialogs, ShellDialogsMessage.Closed()),
    ClickedSearchAll: ($) =>
      $.set($.model)
        .emit(ServerJumpEvents.SearchedAll())
        .send(ShellDialogs, ShellDialogsMessage.Closed()),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
    Closed: ($) => $.evolve({ shown: $.props.open }),
    RequestedClose: ($) =>
      $.emit(ServerJumpEvents.Closed()).send(ShellDialogs, ShellDialogsMessage.Closed()),
  },
  view: (h, { query }) => {
    const { open, orgId, route } = h.props;
    const { fleet } = h.queries;
    const failed = AsyncResult.isFailure(fleet) ? fleet : undefined;
    const loading = AsyncResult.isInitial(fleet);
    const rows = rowsOf(h.queries, query);
    const section = route._tag === "Server" ? route.tab : "overview";
    return Dialog(h, {
      key: "jump",
      open,
      search: true,
      title: "Jump to server",
      onClose: ServerJumpMessage.RequestedClose(),
      onClosed: ServerJumpMessage.Closed(),
      body: (dialog) => [
        h.div.class("shrink-0 px-4 pt-1 pb-3").children(
          FilterField(h, {
            label: "Find a server or project",
            value: query,
            large: true,
            onUpdate: (next) => ServerJumpMessage.UpdatedQuery({ query: next }),
            onEnter: ServerJumpMessage.PressedEnter(),
            decorate: (input) => dialog.initialFocus(input),
          }),
        ),
        h.div
          .class("min-h-0 flex-1 overflow-y-auto overscroll-contain border-t tight:border-t-0")
          .children(
            failed === undefined
              ? null
              : h.div.class("m-3").children(
                  ProblemBanner(h, {
                    title: "Could not load servers",
                    error: failed.cause,
                    retry: { onPress: ServerJumpMessage.ClickedRetry(), pending: failed.waiting },
                  }),
                ),
            h.ul.class("divide-y").children(
              rows.map(({ unit, project }) => {
                const current = route._tag === "Server" && route.unitId === unit.id;
                return h.li.key(unit.id).children(
                  Link(h, paths.server(unit.id, section, orgId))
                    .class(
                      "flex min-h-15 items-center gap-3 px-4 py-2 focus-ring-inset active:bg-accent",
                    )
                    .attr("aria-current", current ? "page" : undefined)
                    .on("click", ServerJumpMessage.ClickedServer())
                    .children(
                      UnitTile(h, unit, unit.icon, "size-8 rounded-md"),
                      h.div
                        .class("min-w-0 flex-1 wrap-anywhere")
                        .children(
                          h.div.class("font-medium").children(unit.name),
                          h.div.class("text-xs text-muted-foreground").children(project),
                        ),
                      current
                        ? Icon(h, "check", "text-brand").attrs({
                            role: "img",
                            "aria-label": "Current server",
                            "aria-hidden": undefined,
                          })
                        : null,
                      StatePill(h, unit),
                    ),
                );
              }),
            ),
            loading || (failed === undefined && rows.length === 0)
              ? h.p
                  .class("p-4 text-center text-muted-foreground")
                  .attr("role", "status")
                  .children(
                    loading
                      ? "Loading servers…"
                      : query.trim() === ""
                        ? "No servers yet"
                        : "No matching servers",
                  )
              : null,
          ),
        PlainButton(h)
          .class(
            "flex min-h-12 shrink-0 items-center justify-start gap-2 border-t px-4 pt-3 phone-sheet-bottom text-sm font-medium text-muted-foreground focus-ring-inset active:bg-accent tight:hidden",
          )
          .on("click", ServerJumpMessage.ClickedSearchAll())
          .children(Icon(h, "search"), "Search all organisations"),
      ],
    });
  },
});

const rowsOf = (
  reads: { readonly fleet: AsyncResult.AsyncResult<Catalog.Fleet, unknown> },
  query: string,
) => {
  const needle = query.trim().toLowerCase();
  return (retainedQueryValue(reads.fleet)?.projects ?? [])
    .flatMap(({ project, units }) => units.map((unit) => ({ unit, project: project.name })))
    .filter(
      ({ unit, project }) =>
        unit.name.toLowerCase().includes(needle) || project.toLowerCase().includes(needle),
    )
    .toSorted((a, b) => Number(needsAttention(b.unit)) - Number(needsAttention(a.unit)));
};
