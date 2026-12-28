import { Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";

import { ListRecipes } from "../../api/queries.ts";
import { retainedQueryValue } from "../../api/retainedQueryValue.ts";
import { ProjectTile } from "../../projects/projectGlyphs.ts";
import { PlainButton } from "../../ui/Button.ts";
import { cn } from "../../ui/cn.ts";
import { FilterField } from "../../ui/FilterField.ts";
import { Fold } from "../../ui/Fold.ts";
import { CheckboxControl } from "../../ui/FormRows.ts";
import { Icon, type IconName } from "../../ui/Icons.ts";
import { iconsOf, UnitTile } from "../../ui/recipeIcons.ts";
import { ScrollFade } from "../../ui/ScrollFade.ts";
import { foundIn, PickGroup, pickedOf, toggled, toggledGroup } from "./serverPicks.ts";

const SearchInput = Html.ref("ServerTreeSearch", "input");

const FEW = 8;
const ROW = "min-h-9 pointer-coarse:min-h-11";

const Folds = Schema.Record(Schema.String, Schema.Boolean);

const ServerTreeMessage = UiSchema.TaggedEnum({
  Searched: { search: Schema.String },
  ToggledFold: { id: Schema.String, open: Schema.Boolean },
  ToggledServer: { id: Ids.UnitId },
  ToggledGroup: { id: Schema.String },
});

const ServerTreeEvents = UiSchema.TaggedEnum({
  Changed: { selected: Schema.Array(Ids.UnitId) },
});

const Glyph = <M>(h: Html.H<M>, icon: IconName) =>
  h.span
    .class("grid size-6 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground")
    .attr("aria-hidden", "true")
    .children(Icon(h, icon, "size-3.5"));

/** Picks servers by project. The list keeps its height during a search, so nothing under it moves. */
export const ServerTree = Html.component({
  name: "ServerTree",
  props: Schema.Struct({
    label: Schema.String,
    groups: Schema.Array(PickGroup),
    selected: Schema.Array(Ids.UnitId),
    loading: Schema.Boolean,
    failed: Schema.Boolean,
  }),
  model: Schema.Struct({
    search: Schema.String,
    started: Schema.Array(Ids.UnitId),
    folds: Folds,
    /** Folds made among the results of a search, which go with it. */
    searchFolds: Folds,
  }),
  message: ServerTreeMessage,
  events: ServerTreeEvents,
  queries: { recipes: { query: ListRecipes, args: () => ({ query: {} }) } },
}).make({
  init: ($) =>
    $.set({ search: "", started: $.props.selected, folds: {}, searchFolds: {} }).run(
      HtmlCommand.Focus.make({ ref: SearchInput, options: { preventScroll: true } }).pipe(
        Command.asNoop,
      ),
    ),
  update: {
    Searched: ($, { search }) => $.evolve({ search, searchFolds: {} }),
    ToggledFold: ($, { id, open }) => {
      const add = (folds: typeof Folds.Type) => ({ ...folds, [id]: open });
      return Str.isEmpty($.model.search.trim())
        ? $.evolve({ folds: add })
        : $.evolve({ searchFolds: add });
    },
    ToggledServer: ($, { id }) =>
      $.emit(ServerTreeEvents.Changed({ selected: toggled($.props.selected, id) })),
    ToggledGroup: ($, { id }) => {
      const group = $.props.groups.find((each) => each.id === id);
      return group === undefined
        ? $.model
        : $.emit(ServerTreeEvents.Changed({ selected: toggledGroup($.props.selected, group) }));
    },
  },
  view: (h, { search, started, folds, searchFolds }) => {
    const { label, groups, selected, loading, failed } = h.props;
    if (groups.length === 0 && !loading && !failed) {
      return h.p.class("text-sm text-muted-foreground").children("No other servers available.");
    }
    const icons = iconsOf(retainedQueryValue(h.queries.recipes)?.recipes);
    const searching = Str.isNonEmpty(search.trim());
    const servers = groups.reduce((sum, group) => sum + group.servers.length, 0);
    const found = foundIn(groups, search);
    const isOpen = (group: PickGroup) =>
      searching
        ? (searchFolds[group.id] ?? true)
        : (folds[group.id] ??
          (servers <= FEW || group.servers.some(({ id }) => started.includes(id))));

    const ServerRow = (server: PickGroup["servers"][number]) => {
      const picked = selected.includes(server.id);
      const barred = server.blocked !== null && !picked;
      const note = server.blocked ?? server.from;
      return h.li.key(server.id).children(
        h.label
          .class(
            "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-muted",
            ROW,
            barred && "cursor-not-allowed",
          )
          .children(
            CheckboxControl(h, {
              key: `server-${server.id}`,
              label: server.name,
              checked: picked,
              disabled: barred,
              onToggle: () => ServerTreeMessage.ToggledServer({ id: server.id }),
            }),
            h.span
              .class("inline-flex", barred && "opacity-50")
              .children(
                server.unit === null
                  ? Glyph(h, "server")
                  : UnitTile(h, server.unit, icons(server.unit), "size-6 [&_svg]:size-3.5"),
              ),
            h.span
              .class(
                "flex min-w-0 flex-1 flex-col wrap-anywhere @sm/tree:flex-row @sm/tree:flex-wrap @sm/tree:items-baseline @sm/tree:gap-x-2",
              )
              .children(
                h.span.class(barred && "opacity-50").children(server.name),
                note === null ? null : h.span.class("text-xs text-muted-foreground").children(note),
              ),
          ),
      );
    };

    const GroupRow = (shown: PickGroup) => {
      const group = groups.find(({ id }) => id === shown.id) ?? shown;
      const picked = pickedOf(group, selected);
      const key = `${searching ? "found" : "all"}:${group.id}`;
      return Fold(h, {
        key,
        open: isOpen(shown),
        onToggle: (open) => ServerTreeMessage.ToggledFold({ id: group.id, open }),
        root: h.li.key(key).class("min-w-0"),
        head: (trigger) => [
          h.div.class("flex min-w-0 items-stretch").children(
            h.span
              .class("flex shrink-0 items-center justify-center px-2 pointer-coarse:min-w-11", ROW)
              .children(
                CheckboxControl(h, {
                  key: `group-${group.id}`,
                  label: `All servers in ${group.name}`,
                  checked: picked.all,
                  indeterminate: picked.some,
                  disabled: picked.none,
                  onToggle: () => ServerTreeMessage.ToggledGroup({ id: group.id }),
                }),
              ),
            trigger(
              PlainButton(h).class(
                cn(
                  "group flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-1 text-left text-sm focus-ring-inset hover:bg-muted",
                  ROW,
                ),
              ),
            ).children(
              group.project === null
                ? Glyph(h, "share")
                : ProjectTile(h, group.project, "size-6 rounded-md"),
              h.span.class("min-w-0 flex-1 font-medium wrap-anywhere").children(group.name),
              h.span
                .class("shrink-0 text-xs text-muted-foreground tabular-nums")
                .children(`${picked.count} of ${group.servers.length}`),
              Icon(
                h,
                "chevronDown",
                "mr-1 size-4 shrink-0 text-muted-foreground group-data-[panel-open]:rotate-180 motion-safe:transition-transform",
              ),
            ),
          ),
        ],
        children: [
          h.ul
            .class("ml-4 border-l pl-1 pointer-coarse:ml-5.5")
            .attr("aria-label", group.name)
            .children(shown.servers.map(ServerRow)),
        ],
      });
    };

    return h.div.class("@container/tree flex min-w-0 flex-col gap-2").children(
      FilterField(h, {
        label: "Find a project or server",
        value: search,
        onUpdate: (next) => ServerTreeMessage.Searched({ search: next }),
        decorate: (input) => input.ref(SearchInput),
      }),
      h.div
        .class("rows-height overflow-y-auto overscroll-contain rounded-lg border p-1")
        .style({ "--rows": `${groups.length + servers}` })
        .onMount(ScrollFade())
        .children(
          h.ul.attr("aria-label", label).children(found.map(GroupRow)),
          failed
            ? h.p
                .key("failed")
                .class("p-2 text-sm text-destructive")
                .attr("role", "alert")
                .children("Some servers could not be loaded.")
            : null,
          loading
            ? h.p
                .key("loading")
                .class("p-2 text-sm text-muted-foreground")
                .attr("role", "status")
                .children("Loading servers…")
            : null,
          found.length === 0 && !loading && !failed
            ? h.p
                .key("none")
                .class("p-4 text-center text-sm text-muted-foreground")
                .attr("role", "status")
                .children("No matching servers.")
            : null,
        ),
      h.p
        .class("text-xs text-muted-foreground tabular-nums")
        .attr("role", "status")
        .children(`${selected.length} selected`),
    );
  },
});
