import type { Html } from "effect/ui/html";
import { Field, Input } from "effect/ui/kit";

import { cn } from "./cn.ts";

export const INPUT =
  "h-8 w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-1 text-base transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/35 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:bg-input/30 pointer-coarse:h-11 desk:text-sm";

export const FIELD_LABEL =
  "w-fit min-w-0 text-xs leading-snug font-medium text-muted-foreground select-none phone:text-sm phone:text-foreground/90";

type InputElement<M> = Html.H<M>["input"];

export const TextField = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly value: string;
    readonly type?: "text" | "password";
    readonly autocomplete?: string;
    readonly disabled?: boolean;
    readonly onUpdate: (value: string) => M;
    readonly decorate?: (input: InputElement<M>) => InputElement<M>;
    readonly className?: string;
    readonly error?: string;
  },
) =>
  Field(h, {
    key: options.key,
    view: (field) =>
      field.root(h.div.class(cn("flex w-full flex-col gap-1.5", options.className))).children(
        field.label(h.label.class(FIELD_LABEL)).children(options.label),
        Input(h, {
          element: field.control(
            (options.decorate ?? ((input) => input))(h.input)
              .class(INPUT)
              .attrs({
                "data-slot": "input",
                type: options.type ?? "text",
                autocomplete: options.autocomplete ?? "off",
              }),
          ),
          props: { disabled: options.disabled === true, value: options.value },
          onUpdate: ({ value }) => options.onUpdate(value),
        }),
        options.error === undefined
          ? null
          : h.p
              .class("text-xs wrap-anywhere text-destructive-foreground")
              .attr("role", "status")
              .children(options.error),
      ),
  });
