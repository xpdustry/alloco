import type { Html } from "effect/ui/html";
import { Input } from "effect/ui/kit";

import { ALLOWED, deniedBecause } from "../account/shared/accessGates.ts";
import { cn } from "../ui/cn.ts";
import { plural } from "../ui/format.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { INPUT } from "../ui/TextField.ts";
import { growBlock, type Room } from "./portLayout.ts";
import { countOf, MAX_PORT, STEPS } from "./portRanges.ts";

export const PortBox = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly value: string;
    readonly placeholder?: string;
    readonly invalid: boolean;
    readonly disabled: boolean;
    readonly className?: string;
    readonly onUpdate: (value: string) => M;
  },
) =>
  Input(h, {
    element: h.input.class(cn(INPUT, "w-24 font-mono tabular-nums", options.className)).attrs({
      type: "text",
      inputmode: "numeric",
      enterkeyhint: "done",
      autocomplete: "off",
      maxlength: `${MAX_PORT}`.length.toString(),
      placeholder: options.placeholder,
      "aria-label": options.label,
      "aria-invalid": options.invalid ? "true" : undefined,
    }),
    props: { disabled: options.disabled, value: options.value },
    onUpdate: ({ value }) => options.onUpdate(value),
  });

const STEP = "min-w-9 px-1.5 font-mono tabular-nums pointer-coarse:min-w-11";

export const SizeSteps = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly what: string;
    readonly size: string;
    readonly room: Room | null;
    readonly shrink: string | null;
    readonly disabled: boolean;
    readonly onSize: (size: string) => M;
  },
) => {
  const { key, what, size, room, shrink, disabled, onSize } = options;
  const count = countOf(size);
  const shrinkBlocked = count !== null && count <= 1 ? "A range has at least 1 port." : shrink;
  return h.span
    .class("inline-flex flex-wrap items-center gap-1")
    .attrs({ role: "group", "aria-label": `Change the size of ${what}` })
    .children(
      GatedButton(h, {
        key: `${key}:shrink`,
        props: {
          label: "−1",
          name: `Remove 1 port from ${what}`,
          variant: "outline",
          size: "xs",
          className: STEP,
          gate: shrinkBlocked === null ? ALLOWED : deniedBecause(shrinkBlocked),
          disabled: disabled || count === null,
        },
        onEmit: { Pressed: () => onSize(String((count ?? 2) - 1)) },
      }),
      STEPS.map((step) => {
        const blocked = growBlock(count ?? 0, step, room);
        return GatedButton(h, {
          key: `${key}:grow:${step}`,
          props: {
            label: `+${step}`,
            name: `Add ${plural(step, "port")} to ${what}`,
            variant: "outline",
            size: "xs",
            className: STEP,
            gate: blocked === null ? ALLOWED : deniedBecause(blocked),
            disabled,
          },
          onEmit: { Pressed: () => onSize(String((count ?? 0) + step)) },
        });
      }),
    );
};
