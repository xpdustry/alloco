import type { Html } from "effect/ui/html";
import { NumberField } from "effect/ui/kit";

import { cn } from "./cn.ts";
import { Icon } from "./Icons.ts";

type InputElement<M> = Html.H<M>["input"];

const FORMAT = { useGrouping: false, maximumFractionDigits: 0 } as const;

const BOX =
  "flex h-8 min-w-0 items-stretch overflow-hidden rounded-lg bg-transparent inset-ring inset-ring-input transition-colors focus-within:ring-3 focus-within:ring-ring/35 focus-within:inset-ring-ring data-invalid:ring-3 data-invalid:ring-destructive/20 data-invalid:inset-ring-destructive data-disabled:opacity-50 dark:bg-input/30 pointer-coarse:h-11";

const STEPPER =
  "grid w-8 shrink-0 place-items-center text-muted-foreground outline-none select-none hover:bg-muted hover:text-foreground data-disabled:text-muted-foreground/40 data-disabled:hover:bg-transparent data-disabled:hover:text-muted-foreground/40 pointer-coarse:w-11 [&_svg]:size-3.5";

/**
 * A whole number typed or stepped in one bordered control. A typed value outside `min` and `max`
 * is kept, for the caller to explain; the buttons and the arrow keys stop at the bounds.
 */
export const NumberPicker = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly value: number | null;
    readonly min?: number | undefined;
    readonly max?: number | undefined;
    readonly buttons?: boolean;
    readonly invalid?: boolean;
    readonly disabled?: boolean;
    readonly className?: string;
    readonly id?: string;
    readonly placeholder?: string | undefined;
    readonly describedBy?: string | undefined;
    readonly decreaseLabel?: string;
    readonly increaseLabel?: string;
    readonly onValue: (value: number | null) => M;
    /** A press or an arrow key that asked to go past `min` (`-1`) or `max` (`1`). */
    readonly onBound?: (direction: -1 | 1) => M;
    readonly decorate?: (input: InputElement<M>) => InputElement<M>;
  },
) => {
  const { value, min, max, onBound } = options;
  const at = (direction: -1 | 1) =>
    value !== null &&
    (direction === 1 ? max !== undefined && value >= max : min !== undefined && value <= min);
  const bounded = (direction: -1 | 1) =>
    onBound !== undefined && at(direction) ? onBound(direction) : undefined;
  const invalid = options.invalid === true;
  return NumberField(h, {
    key: options.key,
    props: {
      value,
      min,
      max,
      step: 1,
      largeStep: 10,
      allowOutOfRange: true,
      format: FORMAT,
      locale: "en-GB",
      disabled: options.disabled === true,
    },
    onEmit: {
      Updated: ({ value: next }) => options.onValue(next),
      Committed: () => undefined,
    },
    view: (field) => {
      const input = (options.decorate ?? ((each) => each))(h.input)
        .class(
          cn(
            "min-w-0 flex-1 bg-transparent px-2.5 font-mono text-base tabular-nums outline-none placeholder:text-muted-foreground desk:text-sm",
            options.buttons !== false && "px-1 text-center",
          ),
        )
        .attrs({
          id: options.id,
          "aria-label": options.label,
          "aria-invalid": invalid ? "true" : undefined,
          "aria-describedby": options.describedBy,
          placeholder: options.placeholder,
          enterkeyhint: "done",
        })
        .on("keydown", ({ key }) =>
          key === "ArrowUp" ? bounded(1) : key === "ArrowDown" ? bounded(-1) : undefined,
        );
      const stepper = (direction: -1 | 1) => {
        const button = h.button
          .class(cn(STEPPER, direction === -1 ? "border-r border-input" : "border-l border-input"))
          .on("click", () => bounded(direction));
        const labelled = button.attr(
          "aria-label",
          direction === -1
            ? (options.decreaseLabel ?? "Decrease")
            : (options.increaseLabel ?? "Increase"),
        );
        return (
          direction === -1
            ? field.decrement({ element: labelled })
            : field.increment({ element: labelled })
        ).children(Icon(h, direction === -1 ? "minus" : "plus"));
      };
      return field.root(h.div.class(cn("min-w-0", options.className))).children(
        field
          .group(h.div.class(BOX))
          .attrs({
            "data-invalid": invalid ? "" : undefined,
            "data-disabled": options.disabled === true ? "" : undefined,
          })
          .children(
            options.buttons === false ? null : stepper(-1),
            field.input(input),
            options.buttons === false ? null : stepper(1),
          ),
      );
    },
  });
};
