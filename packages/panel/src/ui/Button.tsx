import type { ComponentProps } from "react";

import { cn } from "./cn.ts";
import { Button as Primitive } from "./shadcn/button.tsx";
import { Spinner } from "./shadcn/spinner.tsx";

type ButtonProps = ComponentProps<typeof Primitive> & { readonly loading?: boolean };

/** Disabled at once while loading; past the grace its label fades under a centred spinner, keeping its size. */
export function Button({
  variant = "outline",
  loading = false,
  disabled,
  focusableWhenDisabled,
  className,
  children,
  ...props
}: ButtonProps) {
  return (
    <Primitive
      variant={variant}
      disabled={disabled === true || loading}
      focusableWhenDisabled={focusableWhenDisabled === true || loading}
      aria-busy={loading || undefined}
      className={cn("relative", className)}
      {...props}
    >
      <span
        className={cn(
          "inline-flex min-w-0 items-center justify-center gap-inherit",
          loading && "animate-grace-out",
        )}
      >
        {children}
      </span>
      {loading ? <Spinner className="pointer-events-none absolute inset-0 m-auto" /> : null}
    </Primitive>
  );
}
