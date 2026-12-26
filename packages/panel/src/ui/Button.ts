import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button as KitButton } from "effect/ui/kit";

import { cn } from "./cn.ts";
import { Spinner } from "./Icons.ts";

const BASE =
  "group/button touch-target relative inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/35 disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 motion-safe:transition-colors motion-safe:active:not-aria-[haspopup]:translate-y-px [&_svg]:pointer-events-none [&_svg]:shrink-0";

const VARIANTS = {
  default: "bg-primary text-primary-foreground hover:bg-primary/80",
  brand: "bg-brand text-primary-foreground hover:bg-brand/90",
  outline:
    "border-border bg-background hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50",
  ghost:
    "hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
  secondary:
    "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
  destructive:
    "bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30 dark:focus-visible:ring-destructive/40",
} as const;

const SIZES = {
  default: "h-8 gap-1.5 px-2.5 pointer-coarse:h-11",
  xs: "h-6 gap-1 rounded-[min(var(--radius-md),10px)] px-2 text-xs pointer-coarse:h-11 [&_svg:not([class*='size-'])]:size-3",
  sm: "h-7 gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-[0.8rem] pointer-coarse:h-11 [&_svg:not([class*='size-'])]:size-3.5",
  toolbar: "h-8 gap-1 rounded-md px-2.5 text-[0.8rem] [&_svg:not([class*='size-'])]:size-3.5",
  "toolbar-icon": "size-8 rounded-md",
  icon: "size-8 pointer-coarse:size-9",
  "icon-xs":
    "size-6 rounded-[min(var(--radius-md),10px)] pointer-coarse:size-9 [&_svg:not([class*='size-'])]:size-3",
  "icon-sm": "size-7 rounded-[min(var(--radius-md),12px)] pointer-coarse:size-9",
} as const;

export interface ButtonLook {
  readonly variant?: keyof typeof VARIANTS;
  readonly size?: keyof typeof SIZES;
  readonly className?: string | undefined;
}

export const buttonLook = ({ variant = "outline", size = "default", className }: ButtonLook = {}) =>
  cn(BASE, VARIANTS[variant], SIZES[size], className);

export const ButtonShape = <M>(h: Html.H<M>, look: ButtonLook = {}) =>
  h.button.class(buttonLook(look)).attrs({
    "data-slot": "button",
    "data-compact-control":
      look.size === "toolbar" || look.size === "toolbar-icon" ? look.size : undefined,
  });

/** A button that its caller draws, such as a row, a card or a step. It never submits a form. */
export const PlainButton = <M>(h: Html.H<M>) => h.button.attr("type", "button");

export const ROUND =
  "touch-target relative inline-flex size-9 shrink-0 items-center justify-center rounded-full border border-white/20 bg-sidebar/85 p-0 text-foreground shadow-sm backdrop-blur-xl focus-ring hover:bg-sidebar active:bg-accent dark:border-white/20 dark:bg-sidebar/85 dark:hover:bg-sidebar [&_svg]:size-4.5";

export const Button = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: ButtonLook & {
    readonly type?: "button" | "submit";
    readonly form?: string;
    readonly label?: string;
    readonly loading?: boolean;
    readonly disabled?: boolean;
    /** Set for a button that stays on once pressed. */
    readonly pressed?: boolean;
    /** Set for a button that unfolds something below it. */
    readonly expanded?: boolean;
    /** Set for a button that adds or opens something in place, to scroll to it. */
    readonly reveals?: boolean;
    /** Set for a button that opens a dialog. */
    readonly opensDialog?: boolean;
    readonly attrs?: Readonly<Record<string, string>>;
    readonly onPress?: M;
    readonly children: C;
  },
) => {
  const loading = options.loading === true;
  return KitButton(h, {
    element: ButtonShape(h, options).attrs({
      ...options.attrs,
      "data-reveals": options.reveals === true ? "" : undefined,
      form: options.form,
      "aria-label": options.label,
      "aria-pressed": options.pressed === undefined ? undefined : `${options.pressed}`,
      "aria-expanded": options.expanded === undefined ? undefined : `${options.expanded}`,
      "aria-haspopup": options.opensDialog === true ? "dialog" : undefined,
      "aria-busy": loading ? "true" : undefined,
    }),
    props: {
      type: options.type ?? "button",
      disabled: options.disabled === true || loading,
      focusableWhenDisabled: loading,
    },
    onPress: options.onPress,
  }).children(
    h.span
      .class(
        "inline-flex min-w-0 items-center justify-center gap-inherit",
        loading && "animate-grace-out",
      )
      .children(options.children),
    loading ? Spinner(h, "pointer-events-none absolute inset-0 m-auto") : null,
  );
};
