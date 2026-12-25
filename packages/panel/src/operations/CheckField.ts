import type { Html } from "effect/ui/html";

import { cn } from "../ui/cn.ts";
import { CheckboxControl } from "../ui/FormRows.ts";

export const CheckField = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly description?: string;
    readonly checked: boolean;
    readonly disabled?: boolean;
    readonly onChange: (checked: boolean) => M;
    readonly className?: string;
  },
) =>
  h.label
    .key(options.key)
    .class(
      cn(
        "flex w-fit max-w-full items-center gap-2 text-sm leading-5 pointer-coarse:min-h-11",
        options.className,
      ),
    )
    .children(
      CheckboxControl(h, {
        key: options.key,
        label: options.label,
        checked: options.checked,
        disabled: options.disabled === true,
        onToggle: options.onChange,
      }),
      h.span
        .class("flex min-w-0 flex-col gap-1")
        .children(
          h.span.children(options.label),
          options.description === undefined
            ? null
            : h.span.class("text-xs text-muted-foreground").children(options.description),
        ),
    );
