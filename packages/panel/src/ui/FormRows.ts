import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Checkbox, Field, Input, Switch, ToggleGroup } from "effect/ui/kit";

import { Badge } from "./Badge.ts";
import { cn } from "./cn.ts";
import { Icon } from "./Icons.ts";
import { InfoNote } from "./InfoNote.ts";
import { SelectField, type SelectOption } from "./SelectField.ts";
import { INPUT } from "./TextField.ts";

interface RowCopy {
  readonly key: string;
  readonly label: string;
  /** What the setting waits for, behind an icon beside its name. */
  readonly mark?: string | undefined;
  readonly description?: string | undefined;
}

const ROW = "@container/row unfold-ends [[data-slot=field-row]+&]:border-t";

export const MORE_ROWS = "contents [[data-slot=field-row]+&>:first-child]:border-t";

const COLUMN =
  "flex min-h-14 items-center gap-x-6 gap-y-2.5 px-4 py-2.5 @max-lg/row:flex-col @max-lg/row:items-stretch @max-lg/row:py-3.5";

const CONTROL =
  "flex w-72 max-w-1/2 min-w-0 flex-col gap-1.5 @max-lg/row:w-full @max-lg/row:max-w-full";

const LABEL = "text-sm font-medium wrap-anywhere";
const ABOUT = "text-xs text-pretty text-muted-foreground";

export const WaitingMark = <M>(h: Html.H<M>, mark: string | undefined) =>
  mark === undefined
    ? null
    : InfoNote(h, {
        key: "waiting",
        label: mark,
        look: "inline-flex size-4 items-center justify-center text-warning-foreground dark:text-warning",
        children: [Icon(h, "clock", "size-3.5")],
        note: [mark],
      });

const LABEL_LINE = "flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1";

export const WideRow = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: { readonly key?: string; readonly className?: string; readonly children: C },
) => {
  const row = h.div
    .class(
      cn(
        "flex flex-col gap-3 px-4 py-3.5 empty:hidden [[data-slot=field-row]+&]:border-t",
        options.className,
      ),
    )
    .attr("data-slot", "field-row")
    .children(options.children);
  return options.key === undefined ? row : row.key(options.key);
};

export const ValueRow = <
  M,
  const C extends View.Children<M>,
  const D extends string | View.Children<M> = string,
>(
  h: Html.H<M>,
  options: Omit<RowCopy, "description"> & {
    readonly description?: D | undefined;
    /** Shown beside the name. */
    readonly badge?: string | undefined;
    /** For a value of a few words, which stays beside its name on the narrowest phone. */
    readonly short?: boolean;
    readonly children: C;
  },
) =>
  h.div
    .key(options.key)
    .class(ROW)
    .attr("data-slot", "field-row")
    .children(
      h.div
        .class(
          "flex min-h-14 items-center justify-between gap-y-2.5 px-4 py-2.5",
          options.short === true ? "gap-x-4" : "flex-wrap gap-x-6",
        )
        .children(
          h.div
            .class(
              "flex min-w-0 flex-col gap-0.5",
              options.description === undefined || options.short === true
                ? "grow"
                : "grow basis-52",
            )
            .children(
              h.span
                .class(LABEL_LINE)
                .children(
                  h.span.class(LABEL).children(options.label),
                  WaitingMark(h, options.mark),
                  options.badge === undefined
                    ? null
                    : Badge(h, { variant: "outline", size: "sm" }).children(options.badge),
                ),
              options.description === undefined
                ? null
                : h.p.class(ABOUT).children(options.description),
            ),
          h.div
            .class(
              "flex items-center justify-end gap-2 text-sm",
              options.short === true
                ? "shrink-0 whitespace-nowrap"
                : "max-w-full min-w-0 flex-wrap wrap-anywhere @max-sm/row:has-[.pills-track>:nth-child(4)]:w-full",
            )
            .children(options.children),
        ),
    );

export const ControlRow = <
  M,
  const C extends View.Children<M>,
  const D extends string | View.Children<M> = string,
>(
  h: Html.H<M>,
  options: Omit<RowCopy, "description"> & {
    readonly description?: D | undefined;
    readonly tall?: boolean;
    readonly children: C;
  },
) =>
  h.div
    .key(options.key)
    .class(ROW)
    .attr("data-slot", "field-row")
    .children(
      h.div
        .class(cn(COLUMN, options.tall === true && "@lg/row:items-start"))
        .children(
          h.div
            .class("flex min-w-0 flex-1 flex-col gap-0.5")
            .children(
              h.span.class(LABEL).attr("aria-hidden", "true").children(options.label),
              options.description === undefined
                ? null
                : h.p.class(ABOUT).children(options.description),
            ),
          h.div.class(CONTROL).children(options.children),
        ),
    );

export const TextRow = <M>(
  h: Html.H<M>,
  options: RowCopy & {
    readonly value: string;
    readonly type?: "text" | "password" | "url";
    readonly inputMode?: "text" | "numeric" | "decimal" | "url";
    readonly autocomplete?: string;
    readonly placeholder?: string | undefined;
    readonly suffix?: string;
    readonly hint?: string | undefined;
    readonly error?: string | null;
    readonly disabled?: boolean;
    readonly multiline?: boolean;
    readonly mono?: boolean;
    readonly onUpdate: (value: string) => M;
  },
) => {
  const error = options.error ?? null;
  const hinted = error === null && options.hint !== undefined;
  const described = hinted || options.description !== undefined;
  return Field(h, {
    key: options.key,
    props: { invalid: error !== null, described },
    view: (field) =>
      field
        .root(h.div.class(ROW))
        .attr("data-slot", "field-row")
        .children(
          h.div.class(COLUMN).children(
            h.div
              .class("flex min-w-0 flex-1 flex-col gap-0.5")
              .children(
                h.span
                  .class(LABEL_LINE)
                  .children(
                    field.label(h.label.class(LABEL)).children(options.label),
                    WaitingMark(h, options.mark),
                  ),
                options.description === undefined
                  ? null
                  : (hinted ? h.p.class(ABOUT) : field.description(h.p.class(ABOUT))).children(
                      options.description,
                    ),
              ),
            h.div.class(CONTROL).children(
              h.div.class("flex min-w-0 items-center gap-2").children(
                options.multiline === true
                  ? field
                      .control(
                        h.textarea
                          .class(
                            cn(
                              INPUT,
                              "h-auto min-h-20 py-1.5 pointer-coarse:h-auto",
                              options.mono === true && "font-mono",
                            ),
                          )
                          .disabled(options.disabled === true)
                          .value(options.value)
                          .on("input", ({ value }) => options.onUpdate(value)),
                      )
                      .attrs({
                        "data-slot": "textarea",
                        placeholder: options.placeholder,
                        spellcheck: "false",
                      })
                  : Input(h, {
                      element: field.control(
                        h.input.class(INPUT, options.mono === true && "font-mono").attrs({
                          "data-slot": "input",
                          type: options.type ?? "text",
                          inputmode: options.inputMode,
                          autocomplete: options.autocomplete ?? "off",
                          placeholder: options.placeholder,
                          spellcheck: "false",
                        }),
                      ),
                      props: { disabled: options.disabled === true, value: options.value },
                      onUpdate: ({ value }) => options.onUpdate(value),
                    }),
                options.suffix === undefined
                  ? null
                  : h.span.class("shrink-0 text-sm text-muted-foreground").children(options.suffix),
              ),
              error === null
                ? options.hint === undefined
                  ? null
                  : field.description(h.p.class(ABOUT)).children(options.hint)
                : (field
                    .error(h.p.class("text-xs wrap-anywhere text-destructive"))
                    ?.children(error) ?? null),
            ),
          ),
        ),
  });
};

const SwitchControl = <M>(
  h: Html.H<M>,
  options: {
    readonly checked: boolean;
    readonly label: string;
    readonly describedBy?: string | undefined;
    readonly disabled?: boolean;
    readonly onToggle: (checked: boolean) => M;
  },
) =>
  Switch(h, {
    props: { checked: options.checked, disabled: options.disabled === true },
    onToggle: ({ checked }) => options.onToggle(checked),
    view: (parts) =>
      parts
        .root(
          h.button.class(
            "group/switch touch-target relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-transparent bg-foreground/20 p-0.5 focus-ring transition-colors data-checked:bg-brand data-disabled:opacity-50",
          ),
        )
        .attrs({ "aria-label": options.label, "aria-describedby": options.describedBy })
        .children(
          parts.thumb(
            h.span.class(
              "block aspect-square h-full rounded-full bg-foreground shadow-sm transition-transform group-data-checked/switch:translate-x-4 group-data-checked/switch:bg-brand-foreground motion-reduce:transition-none",
            ),
          ),
        ),
  });

export const SwitchRow = <M>(
  h: Html.H<M>,
  options: RowCopy & {
    readonly checked: boolean;
    readonly disabled?: boolean;
    readonly onToggle: (checked: boolean) => M;
  },
) => {
  const about = h.id(`${options.key}-about`);
  return h.div
    .key(options.key)
    .class(ROW)
    .attr("data-slot", "field-row")
    .children(
      h.div.class("flex min-h-14 items-center justify-between gap-x-6 px-4 py-2.5").children(
        h.div
          .class("flex min-w-0 flex-col gap-0.5")
          .children(
            h.span.class(LABEL).children(options.label),
            options.description === undefined
              ? null
              : h.p.class(ABOUT).id(about).children(options.description),
          ),
        SwitchControl(h, {
          ...options,
          describedBy: options.description === undefined ? undefined : about,
        }),
      ),
    );
};

export const SelectRow = <M, const D extends string | View.Children<M> = string>(
  h: Html.H<M>,
  options: Omit<RowCopy, "description"> & {
    readonly description?: D | undefined;
    readonly value: string | null;
    readonly options: ReadonlyArray<SelectOption>;
    readonly placeholder?: string;
    readonly disabled?: boolean;
    readonly onPick: (value: string) => M;
  },
) =>
  ControlRow(h, {
    key: options.key,
    label: options.label,
    description: options.description,
    children: [
      SelectField(h, {
        key: options.key,
        props: {
          label: options.label,
          options: options.options,
          value: options.value,
          disabled: options.disabled === true,
          ...(options.placeholder === undefined ? {} : { placeholder: options.placeholder }),
        },
        onEmit: { Picked: ({ value }) => options.onPick(value) },
      }),
    ],
  });

export const Pills = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly value: string;
    readonly items: ReadonlyArray<{
      readonly value: string;
      readonly label: string;
      readonly swatch?: string;
      readonly disabled?: boolean;
    }>;
    readonly disabled?: boolean;
    readonly stretched?: boolean;
    readonly reveals?: boolean;
    readonly onPick: (value: string) => M;
  },
) =>
  ToggleGroup(h, {
    key: options.key,
    props: {
      value: [options.value],
      items: options.items.map(({ value, disabled = false }) => ({ value, disabled })),
      disabled: options.disabled === true,
    },
    onEmit: {
      Toggled: ({ value: [picked] }) => (picked === undefined ? undefined : options.onPick(picked)),
    },
    view: (group) =>
      group
        .root(
          h.div.class(
            "pills-track flex w-fit max-w-full flex-wrap gap-0.5 rounded-lg border border-input bg-muted/40 p-0.5 dark:bg-input/30",
            options.stretched === true && "phone:w-full",
          ),
        )
        .attr("aria-label", options.label)
        .children(
          options.items.map(({ value, label, swatch }) =>
            group
              .item({
                element: h.button
                  .key(value)
                  .attr("data-reveals", options.reveals === true ? "" : undefined)
                  .class(
                    "touch-target relative inline-flex h-6.5 items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-muted-foreground focus-ring hover:text-foreground disabled:opacity-50 data-[pressed]:bg-background data-[pressed]:text-foreground data-[pressed]:shadow-sm pointer-coarse:min-w-11",
                  ),
                value,
              })
              .children(
                swatch === undefined
                  ? null
                  : h.span
                      .class(
                        "size-4 shrink-0 rounded-full bg-linear-to-br from-card from-50% to-brand to-50% ring-1 ring-foreground/15",
                      )
                      .attrs({ "aria-hidden": "true", "data-imprime": swatch }),
                label,
              ),
          ),
        ),
  });

export const CheckboxControl = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly checked: boolean;
    readonly indeterminate?: boolean;
    readonly disabled?: boolean;
    readonly describedBy?: string | undefined;
    readonly onToggle: (checked: boolean) => M;
  },
) =>
  Checkbox(h, {
    key: options.key,
    props: {
      checked: options.checked,
      indeterminate: options.indeterminate === true,
      disabled: options.disabled === true,
    },
    onEmit: { Toggled: ({ checked }) => options.onToggle(checked) },
    view: (box) =>
      box
        .root(
          h.button.class(
            "relative flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-foreground/25 transition-colors outline-none after:absolute after:-inset-2 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/35 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground data-disabled:opacity-50 data-indeterminate:border-primary data-indeterminate:bg-primary data-indeterminate:text-primary-foreground dark:not-data-checked:not-data-indeterminate:bg-input/30 pointer-coarse:after:-inset-3.75",
          ),
        )
        .attrs({ "aria-label": options.label, "aria-describedby": options.describedBy })
        .children(
          options.indeterminate === true
            ? h.span.class("h-0.5 w-2 rounded-full bg-current").attr("aria-hidden", "true")
            : options.checked
              ? Icon(h, "check", "size-3.5")
              : null,
        ),
  });

export const LabelledCheckbox = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly text?: string;
    readonly checked: boolean;
    readonly disabled?: boolean;
    readonly className?: string;
    readonly onToggle: (checked: boolean) => M;
  },
) =>
  h.label
    .key(options.key)
    .class(
      cn(
        "flex min-h-7 w-fit min-w-0 items-center gap-2 text-sm pointer-coarse:min-h-11",
        options.className,
      ),
    )
    .children(
      CheckboxControl(h, options),
      h.span.class("min-w-0 wrap-anywhere").children(options.text ?? options.label),
    );
