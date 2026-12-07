import { useId, type ComponentProps } from "react";

import { Button } from "./Button.tsx";
import { Tooltip } from "./Tooltip.tsx";

export const denialOf = (gate: { readonly allowed: boolean; readonly reason: string | null }) =>
  gate.allowed ? null : gate.reason;

/** A denied gate keeps the button focusable (`aria-disabled`) so keyboard and screen-reader users reach the reason. */
export function GatedButton({
  gate,
  disabled,
  ...props
}: ComponentProps<typeof Button> & {
  readonly gate: { readonly allowed: boolean; readonly reason: string | null };
}) {
  const reasonId = useId();
  const reason = denialOf(gate);
  return (
    <Tooltip content={reason}>
      <Button
        disabled={disabled === true || !gate.allowed}
        focusableWhenDisabled={reason !== null}
        aria-describedby={reason === null ? undefined : reasonId}
        {...props}
      />
      {reason === null ? null : (
        <span id={reasonId} hidden>
          {reason}
        </span>
      )}
    </Tooltip>
  );
}
