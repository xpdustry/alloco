import { useRef, useState } from "react";

import { useBackDismiss } from "../navigation/router.ts";

/**
 * An `actionsRef` for a Base UI root that Back closes while `open`. The close goes through the
 * root's own `onOpenChange`, so a sheet that must not be dismissed, or asks first, still decides.
 */
export const useBackClose = <A extends { readonly close: () => void }>(
  open: boolean | undefined,
) => {
  const actions = useRef<A | null>(null);
  useBackDismiss(open === true, () => actions.current?.close());
  return actions;
};

interface PopupProps<D> {
  readonly open?: boolean | undefined;
  readonly defaultOpen?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean, details: D) => void) | undefined;
}

/** `useBackClose` for a menu, select or popover: its trigger opens it, so this follows along. */
export const usePopupBackClose = <
  A extends { readonly close: () => void },
  D extends { readonly isCanceled: boolean; readonly reason: string },
>({
  open,
  defaultOpen = false,
  onOpenChange,
}: PopupProps<D>) => {
  const [opened, setOpened] = useState(defaultOpen);
  return {
    actionsRef: useBackClose<A>(open ?? opened),
    onOpenChange: (next: boolean, details: D) => {
      onOpenChange?.(next, details);
      if (details.isCanceled) return;
      // Shown by a passing pointer, it must not cost a desktop its Back.
      setOpened(next && details.reason !== "trigger-hover");
    },
  };
};
