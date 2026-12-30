import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Menu as KitMenu } from "effect/ui/kit";

import { BackHolder } from "./BackHolder.ts";
import { StatusDot } from "./Badge.ts";
import { ButtonShape, ROUND } from "./Button.ts";
import { cn } from "./cn.ts";
import { Icon, IconName } from "./Icons.ts";
import { OrganisationMark } from "./OrganisationMark.ts";
import { PanelTheme } from "./panelTheme.ts";
import { POSITIONER } from "./popupLook.ts";

const MenuMark = Schema.Union([
  Schema.Struct({ organisation: Schema.Struct({ id: Schema.String, name: Schema.String }) }),
  Schema.Struct({ theme: PanelTheme }),
  Schema.Struct({ dot: Schema.Literals(["ok", "danger", "idle"]) }),
]);

export const MenuEntry = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  /** Shown at the end of the entry, such as a count. */
  detail: Schema.optionalKey(Schema.String),
  /** A circle after the detail that shows how full the entry is, from 0 to 1. */
  fill: Schema.optionalKey(Schema.Finite),
  icon: Schema.optionalKey(IconName),
  mark: Schema.optionalKey(MenuMark),
  danger: Schema.optionalKey(Schema.Boolean),
  disabled: Schema.optionalKey(Schema.Boolean),
  /** A second line, such as why the entry is disabled. */
  note: Schema.optionalKey(Schema.String),
  /** Set for one choice of several, which the menu shows as radio items. */
  checked: Schema.optionalKey(Schema.Boolean),
  /** Set for an entry that switches something on or off. */
  ticked: Schema.optionalKey(Schema.Boolean),
  /** Marks the chosen entry of a menu whose entries are commands. */
  current: Schema.optionalKey(Schema.Boolean),
  heading: Schema.optionalKey(Schema.String),
  separated: Schema.optionalKey(Schema.Boolean),
});
export type MenuEntry = typeof MenuEntry.Type;

export const ThemeSwatch = <M>(h: Html.H<M>, theme: PanelTheme) =>
  h.span
    .class(
      "size-4 shrink-0 rounded-full bg-linear-to-br from-card from-50% to-brand to-50% ring-1 ring-foreground/15",
    )
    .attrs({ "aria-hidden": "true", "data-imprime": theme });

const MarkOf = <M>(h: Html.H<M>, { icon, mark }: MenuEntry) => {
  if (mark !== undefined) {
    if ("dot" in mark) return StatusDot(h, mark.dot);
    return "theme" in mark
      ? ThemeSwatch(h, mark.theme)
      : OrganisationMark(h, { ...mark.organisation, small: true });
  }
  return icon === undefined ? null : Icon(h, icon);
};

const CIRCUMFERENCE = 2 * Math.PI * 5;

const FillRing = <M>(h: Html.H<M>, part: number) => {
  const circle = { cx: "7", cy: "7", r: "5", fill: "none", stroke: "currentColor" };
  return h.svg
    .class(
      "size-4 shrink-0 -rotate-90",
      part >= 0.95 ? "text-destructive" : part >= 0.8 ? "text-warning" : "text-muted-foreground",
    )
    .attrs({ viewBox: "0 0 14 14", "aria-hidden": "true" })
    .children(
      h.circle.attrs({ ...circle, "stroke-opacity": "0.25", "stroke-width": "2" }),
      h.circle.attrs({
        ...circle,
        "stroke-width": "2",
        "stroke-dasharray": `${Math.min(1, part) * CIRCUMFERENCE} ${CIRCUMFERENCE}`,
      }),
    );
};

const MenuMessage = UiSchema.TaggedEnum({
  RequestedOpen: { open: Schema.Boolean },
  Picked: { value: Schema.String },
  ReturnedFocus: { value: Schema.String },
  Settled: { open: Schema.Boolean },
});

/** The kit returns focus to the trigger when a menu closes, which would take it from a dialog that opens then. */
const ReturnFocus = Command.make("ReturnFocus", { args: { value: Schema.String } }, ({ value }) =>
  Effect.as(Effect.yieldNow, MenuMessage.ReturnedFocus({ value })),
);

const MenuEvents = UiSchema.TaggedEnum({ Picked: { value: Schema.String } });

export const Menu = Html.component({
  name: "Menu",
  props: Schema.Struct({
    label: Schema.String,
    entries: Schema.Array(MenuEntry),
    round: Schema.optionalKey(Schema.Boolean),
    ghost: Schema.optionalKey(Schema.Boolean),
    /** Set for a menu that ends a row, whose dots line up with the row's text. */
    endsRow: Schema.optionalKey(Schema.Boolean),
    /** Keeps one height for a mouse and a finger, inside a row that has its own target. */
    toolbar: Schema.optionalKey(Schema.Boolean),
    /** The look of a trigger that shows the `trigger` slot instead of three dots. */
    look: Schema.optionalKey(Schema.String),
    attrs: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    side: Schema.optionalKey(Schema.Literals(["top", "right", "bottom", "left"])),
    align: Schema.optionalKey(Schema.Literals(["start", "center", "end"])),
    sideOffset: Schema.optionalKey(Schema.Finite),
    popup: Schema.optionalKey(Schema.String),
  }),
  slots: ["trigger", "footer"],
  model: Schema.Struct({ open: Schema.Boolean, drawn: Schema.Boolean }),
  message: MenuMessage,
  events: MenuEvents,
}).make({
  init: () => ({ open: false, drawn: false }),
  update: {
    RequestedOpen: ($, { open }) => $.evolve(open ? { open, drawn: true } : { open }),
    Picked: ($, { value }) => $.evolve({ open: false }).run(ReturnFocus.make({ value })),
    Settled: ($) => $.evolve({ drawn: $.model.open }),
    ReturnedFocus: ($, { value }) => $.emit(MenuEvents.Picked({ value })),
  },
  view: (h, model) => {
    const {
      look,
      entries,
      round = false,
      ghost = false,
      endsRow = false,
      toolbar = false,
      side = "bottom",
      align = "end",
      sideOffset = 4,
    } = h.props;
    return KitMenu(h, {
      props: {
        open: model.open,
        items: entries,
        side,
        align,
        sideOffset,
      },
      onEmit: {
        Highlighted: () => undefined,
        Picked: ({ value }) => MenuMessage.Picked({ value }),
        RequestedClose: () => MenuMessage.RequestedOpen({ open: false }),
        RequestedOpen: () => MenuMessage.RequestedOpen({ open: true }),
        RequestedQuery: () => undefined,
        Settled: ({ open }) => MenuMessage.Settled({ open }),
      },
      view: (menu) =>
        h.div.class("contents").children(
          menu
            .trigger({
              element:
                look === undefined
                  ? ButtonShape(h, {
                      variant: ghost || endsRow ? "ghost" : "outline",
                      size: round ? "icon" : endsRow && !toolbar ? "icon-sm" : "toolbar-icon",
                      className: round ? ROUND : endsRow ? "touch-target ends-row" : undefined,
                    })
                  : h.button.class(look),
            })
            .attrs({
              "data-slot": "dropdown-menu-trigger",
              ...h.props.attrs,
              "aria-label": h.props.label,
            })
            .children(look === undefined ? Icon(h, "more") : h.slots.trigger),
          menu.positioner(h.div.class(POSITIONER)).children(
            menu
              .popup(
                h.div.class(
                  cn(
                    "z-50 no-scrollbar max-h-(--available-height) w-auto max-w-[min(18rem,var(--available-width))] min-w-44 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-lg bg-popover p-1 text-left text-popover-foreground shadow-md ring-1 ring-foreground/10 transition-none duration-(--duration-pop) outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=top]:slide-in-from-bottom-2 motion-reduce:animate-none! data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:fill-mode-forwards data-closed:zoom-out-95",
                    h.props.popup,
                  ),
                ),
              )
              .attr("data-slot", "dropdown-menu-content")
              .children(
                (model.drawn ? entries : []).flatMap((entry, at) => [
                  entry.separated === true && at > 0
                    ? h.div
                        .key(`before:${entry.value}`)
                        .class("-mx-1 my-1 h-px bg-border")
                        .attr("role", "separator")
                    : null,
                  entry.heading === undefined
                    ? null
                    : h.div
                        .key(`heading:${entry.value}`)
                        .class("px-1.5 py-1 text-xs font-medium text-muted-foreground")
                        .children(entry.heading),
                  menu
                    .item({
                      element: h.div.class(
                        cn(
                          "relative flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 text-sm outline-hidden select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground pointer-coarse:min-h-11 pointer-coarse:px-3 data-disabled:pointer-events-none data-disabled:opacity-50",
                          entry.danger === true &&
                            "text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive dark:data-highlighted:bg-destructive/20",
                        ),
                      ),
                      value: entry.value,
                    })
                    .attrs({
                      "data-slot": "dropdown-menu-item",
                      ...(entry.checked === undefined
                        ? {}
                        : { role: "menuitemradio", "aria-checked": `${entry.checked}` }),
                      ...(entry.ticked === undefined
                        ? {}
                        : { role: "menuitemcheckbox", "aria-checked": `${entry.ticked}` }),
                      "aria-current": entry.current === true ? "true" : undefined,
                    })
                    .children(
                      MarkOf(h, entry),
                      entry.ticked !== undefined && entry.note === undefined
                        ? entry.label
                        : h.span
                            .class("min-w-0 flex-1")
                            .children(
                              h.span
                                .class("flex min-w-0 items-center gap-1.5")
                                .children(
                                  h.span.class("min-w-0 flex-1 truncate").children(entry.label),
                                  entry.detail === undefined
                                    ? null
                                    : h.span
                                        .class(
                                          "ml-3.5 shrink-0 text-xs text-muted-foreground tabular-nums",
                                        )
                                        .children(entry.detail),
                                  entry.fill === undefined ? null : FillRing(h, entry.fill),
                                ),
                              entry.note === undefined
                                ? null
                                : h.span
                                    .class("block text-xs wrap-anywhere text-muted-foreground")
                                    .children(entry.note),
                            ),
                      entry.checked === true || entry.current === true || entry.ticked === true
                        ? Icon(h, "check", "ml-auto opacity-70")
                        : null,
                    ),
                ]),
                h.slots.footer,
                model.open ? BackHolder(h, MenuMessage.RequestedOpen({ open: false })) : null,
              ),
          ),
        ),
    });
  },
});
