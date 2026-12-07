import type { ComponentProps } from "react";

import { Button as Primitive } from "./shadcn/button.tsx";
import { Spinner } from "./shadcn/spinner.tsx";

type ButtonProps = ComponentProps<typeof Primitive> & { readonly loading?: boolean };

export function Button({
  variant = "outline",
  loading = false,
  disabled,
  focusableWhenDisabled,
  children,
  ...props
}: ButtonProps) {
  return (
    <Primitive
      variant={variant}
      disabled={disabled === true || loading}
      focusableWhenDisabled={focusableWhenDisabled === true || loading}
      aria-busy={loading || undefined}
      {...props}
    >
      {loading ? <Spinner /> : null}
      {children}
    </Primitive>
  );
}
