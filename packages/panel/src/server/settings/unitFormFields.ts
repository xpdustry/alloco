import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Field, Input } from "effect/ui/kit";

import { cn } from "../../ui/cn.ts";
import { CheckboxControl } from "../../ui/FormRows.ts";
import { FIELD_LABEL as LABEL, INPUT } from "../../ui/TextField.ts";

const HINT = "text-xs text-pretty text-muted-foreground";
const ERROR = "text-xs wrap-anywhere text-destructive";

const TEXTAREA =
  "field-sizing-fixed min-h-24 w-full rounded-lg border border-input bg-transparent px-2.5 py-2 font-mono text-base transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/35 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:bg-input/30 desk:text-xs";

const GROWING = "field-sizing-content max-h-40 min-h-8 py-1.5 text-sm desk:text-sm";

type InputElement<M> = Html.H<M>["input"];
type AreaElement<M> = Html.H<M>["textarea"];

interface FieldOptions<M> {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly hint?: string | undefined;
  readonly error?: string | null | undefined;
  readonly disabled?: boolean;
  readonly placeholder?: string | undefined;
  readonly className?: string;
  /** Marks a value that has to be given. */
  readonly required?: boolean;
  /** Set for a label that is a name in code, such as a variable's. */
  readonly code?: boolean;
  readonly onUpdate: (value: string) => M;
}

const CODE_LABEL = "w-fit font-mono text-xs wrap-anywhere select-none";

const RequiredMark = <M>(h: Html.H<M>, required: boolean | undefined) =>
  required === true ? h.span.class("text-destructive").children(" *") : null;

const QUIET_LABEL = "w-fit text-xs text-muted-foreground select-none";

export const UnitTextField = <M, const B extends View.Children<M> = []>(
  h: Html.H<M>,
  options: FieldOptions<M> & {
    readonly mono?: boolean;
    readonly quiet?: boolean;
    readonly width?: string;
    readonly beside?: B;
    readonly type?: "text" | "password" | "number";
    readonly numeric?: boolean;
    readonly min?: number | undefined;
    readonly max?: number | undefined;
    readonly decorate?: (input: InputElement<M>) => InputElement<M>;
  },
) =>
  Field(h, {
    key: options.key,
    props: {
      invalid: (options.error ?? null) !== null,
      described: options.hint !== undefined && (options.error ?? null) === null,
    },
    view: (field) =>
      field.root(h.div.class(cn("flex min-w-0 flex-col", "gap-1.5", options.className))).children(
        field
          .label(
            h.label.class(
              options.code === true ? CODE_LABEL : options.quiet === true ? QUIET_LABEL : LABEL,
            ),
          )
          .children(options.label, RequiredMark(h, options.required)),
        h.div.class("flex flex-wrap items-center gap-2").children(
          Input(h, {
            element: field.control(
              (options.decorate ?? ((input) => input))(h.input)
                .class(cn(INPUT, options.mono === true && "font-mono", options.width))
                .attrs({
                  "data-slot": "input",
                  type: options.type ?? "text",
                  inputmode:
                    options.type === "number"
                      ? "numeric"
                      : options.numeric === true
                        ? "decimal"
                        : undefined,
                  min: options.min === undefined ? undefined : `${options.min}`,
                  max: options.max === undefined ? undefined : `${options.max}`,
                  placeholder: options.placeholder,
                  autocomplete: "off",
                  autocapitalize: "off",
                  spellcheck: "false",
                }),
            ),
            props: { disabled: options.disabled === true, value: options.value },
            onUpdate: ({ value }) => options.onUpdate(value),
          }),
          h.span.class("contents").children(options.beside ?? []),
        ),
        options.hint === undefined || (options.error ?? null) !== null
          ? null
          : field.description(h.p.class(HINT)).children(options.hint),
        field.error(h.p.class(ERROR))?.children(options.error ?? ""),
      ),
  });

export const UnitTextArea = <M>(
  h: Html.H<M>,
  options: FieldOptions<M> & {
    readonly growing?: boolean;
    readonly decorate?: (area: AreaElement<M>) => AreaElement<M>;
  },
) =>
  Field(h, {
    key: options.key,
    props: {
      invalid: (options.error ?? null) !== null,
      described: options.hint !== undefined && (options.error ?? null) === null,
    },
    view: (field) =>
      field.root(h.div.class(cn("flex min-w-0 flex-col gap-1.5", options.className))).children(
        field.label(h.label.class(LABEL)).children(options.label),
        field.control(
          (options.decorate ?? ((area) => area))(h.textarea)
            .class(cn(TEXTAREA, options.growing === true && GROWING))
            .value(options.value)
            .disabled(options.disabled === true)
            .on("input", ({ value }) => options.onUpdate(value))
            .attrs({
              "data-slot": "textarea",
              rows: options.growing === true ? "1" : undefined,
              placeholder: options.placeholder,
              autocapitalize: "off",
              spellcheck: "false",
            }),
        ),
        options.hint === undefined || (options.error ?? null) !== null
          ? null
          : field.description(h.p.class(HINT)).children(options.hint),
        field.error(h.p.class(ERROR))?.children(options.error ?? ""),
      ),
  });

export const UnitCheckbox = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly hint?: string | undefined;
    /** Shown beside the label instead of under it. */
    readonly aside?: string | undefined;
    readonly required?: boolean;
    readonly code?: boolean;
    readonly checked: boolean;
    readonly disabled?: boolean;
    readonly onToggle: (checked: boolean) => M;
  },
) =>
  h.label
    .key(options.key)
    .class(
      cn(
        "flex cursor-pointer gap-2 text-sm select-none has-disabled:cursor-not-allowed has-disabled:opacity-50 pointer-coarse:min-h-11",
        options.hint === undefined ? "items-center" : "items-start",
      ),
    )
    .children(
      h.span
        .class(cn("inline-flex", options.hint !== undefined && "mt-0.5"))
        .children(CheckboxControl(h, options)),
      h.span
        .class("flex min-w-0 flex-col gap-0.5 wrap-anywhere")
        .children(
          h.span
            .class(options.code === true && "font-mono text-xs")
            .children(
              options.label,
              RequiredMark(h, options.required),
              options.aside === undefined
                ? null
                : h.span.class("ml-2 text-xs text-muted-foreground").children(options.aside),
            ),
          options.hint === undefined ? null : h.span.class(HINT).children(options.hint),
        ),
    );

export const QuietValue = <M>(h: Html.H<M>, words: string) =>
  h.span.class("text-muted-foreground").children(words);
