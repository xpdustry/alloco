import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Field, Input } from "effect/ui/kit";

import { cn } from "./cn.ts";
import { INPUT } from "./TextField.ts";

type InputElement<M> = Html.H<M>["input"];

export const FIELD_LABEL =
  "w-fit min-w-0 text-xs leading-snug font-medium text-muted-foreground select-none phone:text-sm phone:text-foreground/90";

export interface FormFieldOptions<M> {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly type?: "text" | "password" | "url";
  readonly autocomplete?: string;
  readonly placeholder?: string | undefined;
  readonly hint?: string | undefined;
  readonly error?: string | null | undefined;
  readonly disabled?: boolean;
  readonly mono?: boolean;
  readonly inputMode?: "text" | "numeric" | "decimal" | "url";
  readonly maxLength?: number;
  readonly className?: string;
  readonly inputClass?: string;
  readonly required?: boolean | undefined;
  /** Set for a label that is a name in code. */
  readonly code?: boolean | undefined;
  /** Names the field without showing the label. */
  readonly unlabelled?: boolean | undefined;
  readonly onUpdate: (value: string) => M;
  readonly decorate?: (input: InputElement<M>) => InputElement<M>;
}

export const FormField = <
  M,
  const After extends View.Children<M> = [],
  const Below extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: FormFieldOptions<M> & { readonly after?: After; readonly below?: Below },
) => {
  const error = options.error ?? null;
  return Field(h, {
    key: options.key,
    props: { invalid: error !== null, described: error === null && options.hint !== undefined },
    view: (field) =>
      field.root(h.div.class(cn("flex w-full flex-col gap-2", options.className))).children(
        options.unlabelled === true
          ? null
          : field
              .label(
                h.label.class(
                  options.code === true
                    ? "w-fit font-mono text-xs wrap-anywhere select-none"
                    : FIELD_LABEL,
                ),
              )
              .children(
                options.label,
                options.required === true ? h.span.class("text-destructive").children(" *") : null,
              ),
        h.div.class("relative flex min-w-0 items-center").children(
          Input(h, {
            element: field.control(
              (options.decorate ?? ((input) => input))(h.input)
                .class(
                  cn(
                    INPUT,
                    options.mono === true && "font-mono",
                    options.after !== undefined && "pr-18",
                    options.inputClass,
                  ),
                )
                .attrs({
                  "data-slot": "input",
                  "aria-label": options.unlabelled === true ? options.label : undefined,
                  type: options.type ?? "text",
                  inputmode: options.inputMode,
                  autocomplete: options.autocomplete ?? "off",
                  autocapitalize: "none",
                  autocorrect: "off",
                  spellcheck: "false",
                  placeholder: options.placeholder,
                  maxlength: options.maxLength === undefined ? undefined : `${options.maxLength}`,
                }),
            ),
            props: { disabled: options.disabled === true, value: options.value },
            onUpdate: ({ value }) => options.onUpdate(value),
          }),
          options.after === undefined
            ? null
            : h.div.class("absolute inset-y-0 right-1 flex items-center").children(options.after),
        ),
        options.below,
        error === null
          ? options.hint === undefined
            ? null
            : field
                .description(h.p.class("text-xs text-pretty text-muted-foreground"))
                .children(options.hint)
          : (field.error(h.p.class("text-xs wrap-anywhere text-destructive"))?.children(error) ??
              null),
      ),
  });
};
