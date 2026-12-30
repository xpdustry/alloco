import { Bytes } from "@alloco/contract";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Field, Input } from "effect/ui/kit";

import { cn } from "./cn.ts";
import { FIELD_LABEL } from "./FormField.ts";
import { LabelledCheckbox, WaitingMark, WideRow } from "./FormRows.ts";
import { Icon } from "./Icons.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "./InfoPopover.ts";
import { parseAmount, shownAmount } from "./sliderStops.ts";
import { percent, SliderTrack } from "./SliderTrack.ts";
import { AMOUNT_INPUT, AmountRoom } from "./TextField.ts";

interface SliderOptions<M> {
  readonly key: string;
  readonly label: string;
  readonly unit: string;
  readonly stops: ReadonlyArray<number>;
  readonly value: string;
  /** What the budget leaves, or null without a limit. */
  readonly available?: number | null | undefined;
  readonly disabled: boolean;
  readonly error?: string | null | undefined;
  readonly onChange: (value: string) => M;
}

const comparableAmount = (amount: number, unit: string) =>
  unit === "GiB" ? Math.round(amount * 1024) / 1024 : amount;

const overBudget = <M>({ value, available, unit }: SliderOptions<M>) => {
  const amount = parseAmount(value);
  if (
    available === null ||
    available === undefined ||
    amount === null ||
    comparableAmount(amount, unit) <= comparableAmount(available, unit)
  )
    return null;
  const left =
    unit === "GiB" ? Bytes.format(available * Bytes.GiB) : `${shownAmount(available)} ${unit}`;
  return `Exceeds the ${left} remaining in the budget.`;
};

const labelInSentence = (label: string) =>
  /^[A-Z]{2,}\b/u.test(label) ? label : label.toLowerCase();

const Track = <M>(h: Html.H<M>, options: SliderOptions<M> & { readonly unlimited: boolean }) => {
  const { key, label, unit, stops, value, disabled, error = null, unlimited, onChange } = options;
  const raw = parseAmount(value);
  const amount = raw === null ? null : comparableAmount(raw, unit);
  const available =
    options.available === null || options.available === undefined
      ? null
      : comparableAmount(options.available, unit);
  return SliderTrack(h, {
    key: `track:${key}`,
    props: {
      label,
      stops,
      amount,
      valueText: unlimited ? "Unlimited" : raw === null ? "Not set" : `${shownAmount(raw)} ${unit}`,
      available,
      unlimited,
      disabled,
      invalid: error !== null,
    },
    onEmit: { Picked: ({ stop }) => onChange(shownAmount(stop)) },
  });
};

const StopLabels = <M>(
  h: Html.H<M>,
  options: SliderOptions<M> & { readonly unlimited: boolean },
) => {
  const { stops, value, disabled, unlimited, onChange, available = null } = options;
  const span = Math.max(1, stops.length - 1);
  const amount = unlimited ? null : parseAmount(value);
  return h.div
    .class("relative h-4 pointer-coarse:h-11")
    .attrs({ "aria-hidden": "true", "data-slot": "resource-stops" })
    .children(
      stops.map((stop, index) =>
        h.button
          .key(`${stop}`)
          .class(
            "absolute top-0 flex -translate-x-1/2 items-center justify-center font-mono text-2xs tabular-nums transition-colors hover:text-foreground pointer-coarse:size-11 phone:text-xs",
            !unlimited && available !== null && stop > available
              ? "text-destructive"
              : amount === stop
                ? "text-foreground"
                : "text-muted-foreground",
            span > 5 && index < span && (index % 2 === 1 || index === span - 1) && "max-sm:hidden",
          )
          .disabled(disabled)
          .attrs({
            type: "button",
            tabindex: "-1",
            "data-selected": amount === stop ? "true" : undefined,
            "data-over": !unlimited && available !== null && stop > available ? "true" : undefined,
          })
          .style({ left: percent(index / span), maxWidth: percent(1 / span) })
          .on("click", onChange(shownAmount(stop)))
          .children(`${stop}`),
      ),
    );
};

export const ResourceSlider = <M, const N extends string | View.Children<M> = string>(
  h: Html.H<M>,
  options: SliderOptions<M> & {
    readonly hint?: N | undefined;
    readonly info?: string | undefined;
    readonly mark?: string | undefined;
    readonly unlimited?: { readonly on: boolean; readonly onToggle: (on: boolean) => M };
    readonly className?: string | undefined;
  },
) => {
  const { key, label, unit, value, disabled, hint, info, mark, unlimited, className, onChange } =
    options;
  const uncapped = unlimited?.on === true;
  const error = options.error ?? (uncapped ? null : overBudget(options));
  const complains =
    options.error !== undefined || (options.available !== undefined && options.available !== null);
  return Field(h, {
    key,
    props: { invalid: error !== null, described: error === null && hint !== undefined },
    view: (field) => {
      const name = field.label(h.label.class(FIELD_LABEL)).children(label);
      const title =
        info === undefined && mark === undefined
          ? name
          : h.span.class("inline-flex min-w-0 items-center gap-1.5").children(
              name,
              WaitingMark(h, mark),
              info === undefined
                ? null
                : InfoPopover(h, {
                    key: `about:${key}`,
                    props: {},
                    view: (popover) =>
                      h.span.class("contents").children(
                        popover
                          .trigger({ element: h.button, openOnHover: true, delay: 250 })
                          .class(
                            "touch-target relative inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground focus-ring hover:text-foreground",
                          )
                          .attrs({
                            type: "button",
                            "aria-label": `About ${labelInSentence(label)}`,
                          })
                          .children(Icon(h, "info", "size-3.5")),
                        popover
                          .portal(h.div)
                          ?.children(
                            popover
                              .positioner(h.div.class(INFO_POSITIONER))
                              .children(popover.popup(h.div.class(INFO_POPUP.note)).children(info)),
                          ) ?? null,
                      ),
                  }),
            );
      const note =
        error === null
          ? hint === undefined
            ? complains
              ? h.p.key("note").class("min-h-4 text-xs")
              : null
            : field.description(h.p.class("min-h-4 text-xs text-muted-foreground")).children(hint)
          : (field.error(h.p.class("min-h-4 text-xs text-destructive"))?.children(error) ?? null);
      const rail = [
        Track(h, { ...options, error, unlimited: uncapped }),
        StopLabels(h, { ...options, unlimited: uncapped }),
      ];
      const amount = [
        AmountRoom(h).children(
          Input(h, {
            element: field.control(
              h.input
                .class(cn(AMOUNT_INPUT, "w-20 placeholder:font-sans disabled:opacity-70 sm:w-24"))
                .attrs({
                  type: "number",
                  inputmode: "decimal",
                  min: "0",
                  step: "any",
                  autocomplete: "off",
                  placeholder: uncapped ? "∞" : undefined,
                }),
            ),
            props: { disabled: disabled || uncapped, value },
            onUpdate: (typed) => onChange(typed.value),
          }),
        ),
        h.span
          .class("w-8 shrink-0 text-xs text-muted-foreground sm:w-9 phone:w-10.5 phone:text-sm")
          .children(unit),
      ];
      if (unlimited === undefined) {
        return field
          .root(h.div.class(cn("flex min-w-0 flex-col gap-2", className)))
          .children(
            h.div
              .class("flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1")
              .children(
                title,
                h.span
                  .class(
                    "ml-auto flex min-h-7 min-w-0 items-center gap-1.5 pointer-coarse:min-h-11",
                  )
                  .children(amount),
              ),
            h.div.class("mx-5.5").children(rail),
            note,
          );
      }
      return field
        .root(h.div.class(className ?? ""))
        .attrs({
          role: "group",
          "aria-label": label,
          "data-budget-row": "",
          "data-uncapped": uncapped ? "true" : undefined,
        })
        .children(
          title,
          h.div.attr("data-budget", "rail").children(rail),
          h.div.attr("data-budget", "amount").children(amount),
          h.div.attr("data-budget", "unlimited").children(
            LabelledCheckbox(h, {
              key: `unlimited:${key}`,
              label: `Unlimited ${label}`,
              text: "Unlimited",
              checked: uncapped,
              disabled,
              className: "text-xs text-muted-foreground",
              onToggle: unlimited.onToggle,
            }),
          ),
          h.div.attr("data-budget", "note").children(note),
        );
    },
  });
};

export const SliderRow = <M, const N extends string | View.Children<M> = string>(
  h: Html.H<M>,
  options: SliderOptions<M> & {
    readonly hint?: N | undefined;
    readonly info?: string | undefined;
    readonly mark?: string | undefined;
  },
) =>
  WideRow(h, {
    key: `row:${options.key}`,
    className: "py-2.5",
    children: [
      ResourceSlider(h, {
        ...options,
        className:
          "pointer-coarse:[&_[data-slot=resource-stops]]:h-6 pointer-coarse:[&_[data-slot=resource-stops]_button]:items-start [&_label]:text-sm [&_label]:font-medium [&_label]:text-foreground",
      }),
    ],
  });
