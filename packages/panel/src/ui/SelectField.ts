import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Component, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Select } from "effect/ui/kit";

import { BackHolder } from "./BackHolder.ts";
import { cn } from "./cn.ts";
import { Icon } from "./Icons.ts";
import { RoleGlyph } from "./RoleGlyph.ts";
import { FIELD_LABEL } from "./TextField.ts";

const SelectOption = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  group: Schema.optionalKey(Schema.String),
  disabled: Schema.optionalKey(Schema.Boolean),
  roleId: Schema.optionalKey(Schema.String),
});
export type SelectOption = typeof SelectOption.Type;

const TakeFocus = Mount.make("TakeFocus", {}, (button: HTMLElement) =>
  Effect.callback<typeof Component.noop>((resume) => {
    const frame = requestAnimationFrame(() => {
      button.focus();
      resume(Effect.succeed(Component.noop));
    });
    return Effect.sync(() => cancelAnimationFrame(frame));
  }),
);

export const SelectFieldMessage = UiSchema.TaggedEnum({
  RequestedOpen: { open: Schema.Boolean },
  Picked: { value: Schema.String },
});

export const SelectFieldEvents = UiSchema.TaggedEnum({ Picked: { value: Schema.String } });

/** The kit reads an empty value as "nothing selected", so an "Everywhere" choice needs a value. */
const PREFIX = "choice:";

const LABELS = {
  hidden: "sr-only",
  plain: FIELD_LABEL,
  quiet: FIELD_LABEL,
  code: "w-fit font-mono text-xs wrap-anywhere select-none",
};

const SELECT_TRIGGER =
  "touch-target flex h-8 w-full min-w-0 items-center justify-between gap-1.5 rounded-lg border border-input bg-transparent py-1 pr-2 pl-2.5 text-left text-base font-normal whitespace-nowrap transition-colors outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/35 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive dark:bg-input/30 dark:hover:bg-input/50 pointer-coarse:h-11 desk:text-sm [&_svg]:pointer-events-none [&_svg]:shrink-0";

const LOOKS = {
  filter: "@max-4xl:text-sm",
  row: "text-sm @2xl/volumes:text-xs",
  small: "w-17 text-xs desk:text-xs",
  quiet:
    "h-8 w-auto shrink-0 border-0 bg-transparent px-1.5 pointer-coarse:h-8 text-xs text-muted-foreground shadow-none hover:text-foreground dark:bg-transparent",
} as const;

const POSITIONER = "isolate z-50 m-0 overflow-visible border-0 bg-transparent p-0 outline-none";

const POPUP =
  "relative z-50 flex max-h-(--available-height) w-max max-w-(--available-width) min-w-(--anchor-width) origin-(--transform-origin) flex-col overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10 transition-none duration-(--duration-pop) outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=top]:slide-in-from-bottom-2 motion-reduce:animate-none! data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-closed:fill-mode-forwards";

const ITEM =
  "relative flex w-full cursor-default items-center gap-1.5 rounded-md py-1 pr-8 pl-1.5 text-sm font-normal outline-hidden select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground pointer-coarse:min-h-11 data-disabled:pointer-events-none data-disabled:opacity-50";

const groupsOf = (options: ReadonlyArray<SelectOption>) => {
  const groups = new Map<string | null, Array<SelectOption>>();
  for (const option of options) {
    const group = option.group ?? null;
    groups.set(group, [...(groups.get(group) ?? []), option]);
  }
  return [...groups];
};

export const SelectField = Html.component({
  name: "SelectField",
  props: Schema.Struct({
    label: Schema.String,
    labelLook: Schema.optionalKey(Schema.Literals(["hidden", "plain", "quiet", "code"])),
    options: Schema.Array(SelectOption),
    /** A value that no option has shows the placeholder. */
    value: Schema.NullOr(Schema.String),
    placeholder: Schema.optionalKey(Schema.String),
    hint: Schema.optionalKey(Schema.String),
    required: Schema.optionalKey(Schema.Boolean),
    disabled: Schema.optionalKey(Schema.Boolean),
    className: Schema.optionalKey(Schema.String),
    /** `quiet` reads as text in a row with other text. */
    look: Schema.optionalKey(Schema.Literals(["small", "quiet", "filter", "row"])),
    align: Schema.optionalKey(Schema.Literals(["start", "end"])),
    /** Takes the focus when the field appears, once a dialog has moved the focus it lost. */
    focused: Schema.optionalKey(Schema.Boolean),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: SelectFieldMessage,
  events: SelectFieldEvents,
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpen: ($, { open }) => $.evolve({ open }),
    Picked: ($, { value }) => {
      const closed = $.set({ open: false });
      return value === $.props.value ? closed : closed.emit(SelectFieldEvents.Picked({ value }));
    },
  },
  view: (h, model) => {
    const { label, labelLook = "hidden", options, value, hint, className, focused } = h.props;
    const button = focused === true ? h.button.onMount(TakeFocus()) : h.button;
    const picked = options.find((option) => option.value === value);
    return Select(h, {
      props: {
        open: model.open,
        items: options.map((option) => ({ ...option, value: `${PREFIX}${option.value}` })),
        value: picked === undefined ? null : `${PREFIX}${picked.value}`,
        placeholder: h.props.placeholder ?? "Choose…",
        disabled: h.props.disabled === true,
        alignItemWithTrigger: false,
        side: "bottom",
        align: h.props.align ?? "start",
        sideOffset: 4,
      },
      onEmit: {
        Picked: ({ value: next }) =>
          typeof next === "string"
            ? SelectFieldMessage.Picked({ value: next.slice(PREFIX.length) })
            : undefined,
        RequestedClose: () => SelectFieldMessage.RequestedOpen({ open: false }),
        RequestedOpen: () => SelectFieldMessage.RequestedOpen({ open: true }),
        Settled: () => undefined,
      },
      view: (select) => {
        const item = (option: SelectOption) =>
          select
            .item({
              element: h.div.key(option.value).class(ITEM),
              value: `${PREFIX}${option.value}`,
            })
            .attr("data-slot", "select-item")
            .children(
              option.roleId === undefined ? null : RoleGlyph(h, option.roleId),
              select.itemText(h.div.class("min-w-0 flex-1 truncate")).children(option.label),
              select
                .itemIndicator({
                  element: h.span.class(
                    "pointer-events-none absolute right-2 flex size-4 items-center justify-center",
                  ),
                  value: `${PREFIX}${option.value}`,
                })
                ?.children(Icon(h, "check", "size-4")),
            );
        return h.div
          .class(cn("flex w-full min-w-0 flex-col", labelLook !== "hidden" && "gap-1.5", className))
          .children(
            select
              .label(h.div.class(LABELS[labelLook]))
              .children(
                label,
                h.props.required === true
                  ? h.span.class("text-destructive").attrs({ "aria-hidden": "true" }).children(" *")
                  : null,
              ),
            select
              .trigger(
                button.class(
                  cn(SELECT_TRIGGER, h.props.look === undefined ? undefined : LOOKS[h.props.look]),
                ),
              )
              .attrs({
                "data-slot": "select-trigger",
                "data-compact-control": h.props.look === "quiet" ? "range" : undefined,
                "aria-label": labelLook === "hidden" ? label : undefined,
              })
              .children(
                picked?.roleId === undefined ? null : RoleGlyph(h, picked.roleId),
                select.value(
                  h.span.class(
                    cn("min-w-0 flex-1 truncate", picked === undefined && "text-muted-foreground"),
                  ),
                ),
                select
                  .icon(
                    h.span.class(
                      "text-muted-foreground transition-transform duration-(--duration-pop) data-popup-open:rotate-180 motion-reduce:transition-none",
                    ),
                  )
                  .children(Icon(h, "chevronDown", "size-4")),
              ),
            hint === undefined
              ? null
              : h.p
                  .class("text-xs leading-relaxed text-pretty text-muted-foreground")
                  .children(hint),
            select.mounted
              ? select.positioner(h.div.class(POSITIONER)).children(
                  select
                    .popup(h.div.class(POPUP))
                    .attr("data-slot", "select-content")
                    .children(
                      model.open
                        ? BackHolder(h, SelectFieldMessage.RequestedOpen({ open: false }))
                        : null,
                      select
                        .list(
                          h.div.class(
                            "no-scrollbar max-h-80 min-h-0 scroll-py-6 overflow-y-auto p-1",
                          ),
                        )
                        .attrs(model.open ? {} : { "aria-labelledby": "" })
                        .children(
                          groupsOf(options).map(([group, grouped]) =>
                            group === null
                              ? h.div.key("ungrouped").children(grouped.map(item))
                              : select.group({ element: h.div.key(group), group }).children(
                                  select
                                    .groupLabel({
                                      element: h.div.class(
                                        "px-1.5 pt-2 pb-1 text-xs font-medium text-muted-foreground",
                                      ),
                                      group,
                                    })
                                    .children(group),
                                  grouped.map(item),
                                ),
                          ),
                        ),
                    ),
                )
              : null,
          );
      },
    });
  },
});
