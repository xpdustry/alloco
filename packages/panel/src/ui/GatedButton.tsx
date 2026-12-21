import { useId, type ComponentProps } from "react";

import { Button } from "./Button.tsx";
import { Tooltip } from "./Tooltip.tsx";

export const denialOf = (gate: { readonly allowed: boolean; readonly reason: string | null }) =>
  gate.allowed ? null : gate.reason;

/** A denied gate keeps the button focusable (`aria-disabled`) so keyboard and screen-reader users reach the reason. */
export function GatedButton({
  gate,
  disabled,
  tip,
  wrapper,
  ...props
}: ComponentProps<typeof Button> & {
  readonly gate: { readonly allowed: boolean; readonly reason: string | null };
  /** What the button does, on hover, while nothing denies it. */
  readonly tip?: string;
  /** Places the button among its siblings where it has a `tip`. */
  readonly wrapper?: string | undefined;
}) {
  const reasonId = useId();
  const reason = denialOf(gate);
  return (
    <Tooltip content={reason ?? tip} className={wrapper}>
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

/**
 * What adds to a list or invites to it, above the list: whoever may not do it does not see it. While
 * that is being checked, or could not be, it is a `GatedButton`.
 */
export function AddButton({
  gate,
  ...props
}: ComponentProps<typeof GatedButton> & {
  readonly gate: ComponentProps<typeof GatedButton>["gate"] & { readonly state: string };
}) {
  return gate.state === "denied" ? null : <GatedButton gate={gate} {...props} />;
}
