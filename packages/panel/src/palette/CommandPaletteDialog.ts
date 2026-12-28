import * as Schema from "effect/Schema";
import { Component, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { ListNavigation } from "effect/ui/kit";

import { ProjectGlyph } from "../projects/projectGlyphs.ts";
import { Badge } from "../ui/Badge.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { Dialog } from "../ui/Dialog.ts";
import { Icon } from "../ui/Icons.ts";
import { UnitTile } from "../ui/recipeIcons.ts";
import { ScrollFade } from "../ui/ScrollFade.ts";
import { CommandPaletteItem, FailedRead } from "./CommandPaletteItem.ts";
import { matchItems } from "./matchItems.ts";

const DialogMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { query: Schema.String },
  PressedKey: { key: Schema.String },
  PointedAt: { id: Schema.String },
  Picked: { id: Schema.String },
  RequestedClose: {},
  Closed: {},
  ClickedRetry: {},
});

const DialogEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  Closed: {},
  Picked: { id: Schema.String },
  Retried: {},
});

const Row = Html.ref("CommandPalette.option", "div");

const shownIn = (items: ReadonlyArray<CommandPaletteItem>, query: string) =>
  matchItems(items, query)
    .flatMap((group) => group.items)
    .filter(({ disabled }) => disabled !== true);

const activeIn = (shown: ReadonlyArray<CommandPaletteItem>, active: string | null) =>
  Math.max(
    0,
    shown.findIndex(({ id }) => id === active),
  );

const scrollTo = (id: string) =>
  HtmlCommand.scrollIntoView(Row.at(id), () => Component.noop, { block: "nearest" });

const MarkOf = <M>(h: Html.H<M>, { mark, icon }: CommandPaletteItem) => {
  if (mark === undefined) return icon === undefined ? null : Icon(h, icon);
  return "unit" in mark
    ? UnitTile(h, mark.unit, mark.unit.icon, "size-6 [&_svg]:size-4")
    : ProjectGlyph(h, mark.project, "size-4");
};

const RowText = <M>(h: Html.H<M>, item: CommandPaletteItem) => [
  h.span
    .key("label")
    .class("min-w-0 flex-1 wrap-anywhere", item.code === true && "font-mono")
    .children(
      item.label,
      item.below === undefined || item.below.length === 0
        ? null
        : h.span
            .class(
              "flex gap-x-2 text-xs text-muted-foreground",
              item.belowCode === true && "font-mono",
            )
            .children(item.below.map((part) => h.span.key(part).children(part))),
    ),
  item.detail === undefined
    ? null
    : h.span
        .key("detail")
        .class(
          "max-w-1/2 truncate text-xs",
          item.detailTone === undefined
            ? "text-muted-foreground"
            : cn("font-semibold", item.detailTone),
        )
        .children(item.detail),
  item.badge === undefined
    ? null
    : Badge(h, { variant: "secondary", size: "sm" }).key("badge").children(item.badge),
];

export const CommandPaletteDialog = Html.component({
  name: "CommandPaletteDialog",
  props: Schema.Struct({
    open: Schema.Boolean,
    items: Schema.Array(CommandPaletteItem),
    loading: Schema.Boolean,
    title: Schema.optionalKey(Schema.String),
    description: Schema.optionalKey(Schema.String),
    placeholder: Schema.optionalKey(Schema.String),
    empty: Schema.optionalKey(Schema.String),
    failed: Schema.optionalKey(FailedRead),
  }),
  model: Schema.Struct({ query: Schema.String, active: Schema.NullOr(Schema.String) }),
  message: DialogMessage,
  events: DialogEvents,
}).make({
  init: () => ({ query: "", active: null }),
  update: {
    UpdatedQuery: ($, { query }) => {
      const [first] = shownIn($.props.items, query);
      const next = $.set({ query, active: null });
      return first === undefined ? next : next.run(scrollTo(first.id));
    },
    PressedKey: ($, { key }) => {
      const shown = shownIn($.props.items, $.model.query);
      const at = activeIn(shown, $.model.active);
      if (key === "Enter") {
        const picked = shown[at];
        return picked === undefined ? $.model : $.emit(DialogEvents.Picked({ id: picked.id }));
      }
      const target = ListNavigation.target(key, { at, last: shown.length - 1 });
      const next = target === undefined ? undefined : shown[target];
      return next === undefined ? $.model : $.evolve({ active: next.id }).run(scrollTo(next.id));
    },
    PointedAt: ($, { id }) => $.evolve({ active: id }),
    Picked: ($, { id }) => $.emit(DialogEvents.Picked({ id })),
    RequestedClose: ($) => $.emit(DialogEvents.RequestedClose()),
    Closed: ($) => $.emit(DialogEvents.Closed()),
    ClickedRetry: ($) => $.emit(DialogEvents.Retried()),
  },
  view: (h, model) => {
    const { failed } = h.props;
    const groups = matchItems(h.props.items, model.query);
    const shown = shownIn(h.props.items, model.query);
    const active = shown[activeIn(shown, model.active)]?.id;
    const optionId = (id: string) => h.id("option", id);
    const notice = h.props.loading
      ? "Searching…"
      : groups.length === 0
        ? (h.props.empty ?? "No matching results.")
        : null;
    return Dialog(h, {
      open: h.props.open,
      palette: true,
      title: h.props.title ?? "Search",
      description: h.props.description ?? "Search servers, projects, recipes, and pages",
      onClose: DialogMessage.RequestedClose(),
      onClosed: DialogMessage.Closed(),
      body: (dialog) => [
        h.div
          .class(
            "shrink-0 px-2 pt-2 in-data-[slot=sheet-content]:px-4 in-data-[slot=sheet-content]:pt-1",
          )
          .children(
            h.div
              .class(
                "group/input-group relative flex h-11 w-full min-w-0 items-center rounded-lg border border-input transition-colors outline-none has-[input:focus-visible]:border-ring has-[input:focus-visible]:ring-3 has-[input:focus-visible]:ring-ring/35 in-data-[slot=dialog-content]:h-9 dark:bg-input/30",
              )
              .attrs({ role: "group", "data-slot": "input-group" })
              .children(
                h.span
                  .class("pointer-events-none flex shrink-0 pl-2 text-muted-foreground")
                  .children(Icon(h, "search")),
                dialog
                  .initialFocus(h.input)
                  .class(
                    "h-full w-full min-w-0 flex-1 border-0 bg-transparent px-1.5 py-1 text-base outline-none in-data-[slot=sheet-content]:min-h-11 desk:in-data-[slot=dialog-content]:text-sm",
                  )
                  .attrs({
                    type: "text",
                    role: "combobox",
                    "data-slot": "input-group-control",
                    autocomplete: "off",
                    autocapitalize: "off",
                    spellcheck: "false",
                    enterkeyhint: "go",
                    placeholder: h.props.placeholder ?? "Search all organisations…",
                    "aria-label": h.props.title ?? "Search all organisations",
                    "aria-autocomplete": "list",
                    "aria-expanded": "true",
                    "aria-controls": h.id("list"),
                    "aria-activedescendant": active === undefined ? undefined : optionId(active),
                  })
                  .value(model.query)
                  .on("input", ({ value }) => DialogMessage.UpdatedQuery({ query: value }))
                  .on(
                    "keydown",
                    (event) =>
                      ListNavigation.isKey(event) || (event.key === "Enter" && !event.composing)
                        ? DialogMessage.PressedKey({ key: event.key })
                        : undefined,
                    { preventDefault: true },
                  ),
              ),
          ),
        failed === undefined
          ? null
          : h.div.class("m-2 shrink-0").children(
              ProblemBanner(h, {
                raised: false,
                title: failed.title,
                error: failed.error,
                retry: { onPress: DialogMessage.ClickedRetry(), pending: failed.pending },
              }),
            ),
        h.div
          .class(
            "no-scrollbar max-h-72 min-h-0 scroll-py-1 overflow-x-hidden overflow-y-auto overscroll-contain px-1 pb-1 outline-none in-data-[slot=sheet-content]:max-h-none in-data-[slot=sheet-content]:flex-1 in-data-[slot=sheet-content]:phone-sheet-bottom in-data-[slot=sheet-content]:px-3",
          )
          .attr("data-slot", "command-list")
          .onMount(ScrollFade())
          .children(
            h.div
              .id(h.id("list"))
              .attrs({ role: "listbox", "aria-label": "Results" })
              .children(
                groups.map(({ name, items }, index) =>
                  h.div
                    .key(name)
                    .class("p-1", index > 0 && model.query.trim() === "" && "border-t")
                    .attrs({ role: "group", "aria-labelledby": h.id("group", name) })
                    .children(
                      h.div
                        .id(h.id("group", name))
                        .class("px-2 py-1.5 text-xs font-medium text-muted-foreground")
                        .children(name),
                      items.map((item) =>
                        h.div
                          .key(item.id)
                          .ref(Row.at(item.id))
                          .id(optionId(item.id))
                          .class(
                            "flex cursor-default items-center gap-2 rounded-lg px-2 py-1.5 select-none aria-disabled:opacity-50 aria-selected:bg-muted aria-selected:text-foreground pointer-coarse:min-h-11",
                            item.code === true && "text-xs",
                          )
                          .attrs({
                            role: "option",
                            "aria-selected": `${item.id === active}`,
                            "aria-disabled": item.disabled === true ? "true" : undefined,
                          })
                          .on("pointermove", () =>
                            item.id === active || item.disabled === true
                              ? undefined
                              : DialogMessage.PointedAt({ id: item.id }),
                          )
                          .on("click", () =>
                            item.disabled === true
                              ? undefined
                              : DialogMessage.Picked({ id: item.id }),
                          )
                          .children(MarkOf(h, item), RowText(h, item)),
                      ),
                    ),
                ),
              ),
            h.p
              .class("py-6 text-center text-sm empty:hidden")
              .attr("role", "status")
              .children(notice),
          ),
      ],
    });
  },
});
