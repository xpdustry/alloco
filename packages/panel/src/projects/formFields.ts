import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Field, Input } from "effect/ui/kit";

import { cn } from "../ui/cn.ts";
import { Icon, type IconName, Spinner } from "../ui/Icons.ts";
import { FIELD_LABEL as LABEL, INPUT } from "../ui/TextField.ts";

const HINT = "text-xs leading-relaxed text-pretty text-muted-foreground";
const ERROR = "text-xs leading-relaxed text-destructive-foreground";

interface FieldOptions<M> {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly hint?: string | undefined;
  readonly error?: string | null;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly mono?: boolean;
  readonly className?: string;
  readonly onUpdate: (value: string) => M;
}

export const TextInputField = <M>(
  h: Html.H<M>,
  options: FieldOptions<M> & {
    readonly type?: "text" | "password";
    readonly inputmode?: "decimal" | "numeric" | "url";
    readonly focus?: (input: Html.H<M>["input"]) => Html.H<M>["input"];
  },
) => {
  const error = options.error ?? null;
  return Field(h, {
    key: options.key,
    props: { invalid: error !== null, described: options.hint !== undefined },
    view: (field) =>
      field
        .root(h.div.class(cn("flex w-full min-w-0 flex-col gap-1.5", options.className)))
        .children(
          field.label(h.label.class(LABEL)).children(options.label),
          Input(h, {
            element: field.control(
              (options.focus ?? ((input) => input))(h.input)
                .class(cn(INPUT, options.mono === true && "font-mono"))
                .attrs({
                  "data-slot": "input",
                  type: options.type ?? "text",
                  inputmode: options.inputmode,
                  placeholder: options.placeholder,
                  autocomplete: options.type === "password" ? "new-password" : "off",
                  autocapitalize: "none",
                  spellcheck: "false",
                }),
            ),
            props: { disabled: options.disabled === true, value: options.value },
            onUpdate: ({ value }) => options.onUpdate(value),
          }),
          options.hint === undefined
            ? null
            : field.description(h.p.class(HINT)).children(options.hint),
          field.error(h.p.class(ERROR))?.children(error),
        ),
  });
};

const NOTES = {
  info: ["info", "border-info-border bg-info-surface"],
  warning: ["alert", "border-warning-border bg-warning-surface"],
} as const satisfies Record<string, readonly [icon: IconName, look: string]>;

export const InlineNote = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  tone: keyof typeof NOTES,
  children: C,
) => {
  const [icon, look] = NOTES[tone];
  return h.div
    .class(cn("flex min-w-0 items-start gap-2.5 rounded-lg border px-3 py-2.5 text-sm", look))
    .attr("role", "status")
    .children(
      Icon(h, icon, "mt-0.5 size-4 shrink-0"),
      h.div.class("flex min-w-0 flex-1 flex-col gap-2 wrap-anywhere").children(children),
    );
};

export const PendingBlock = <M>(h: Html.H<M>, label: string) =>
  h.div
    .key("pending")
    .class("grid flex-1 place-items-center py-16")
    .attrs({ role: "status", "aria-label": label, "data-awaited": "" })
    .children(Spinner(h, "text-muted-foreground"));
