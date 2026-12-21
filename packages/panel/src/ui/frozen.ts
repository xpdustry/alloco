import { useEffect } from "react";

/**
 * Takes focus from the field a form was sent from, then gives it back. While it is sent the form is
 * `inert`, as an edit made then would be lost once it lands, but Safari still types into its field.
 */
export const useFocusAfter = (frozen: boolean) => {
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- focus lives outside React: the field that held it is remembered while its form is inert.
  useEffect(() => {
    if (!frozen) return;
    const field = document.activeElement;
    if (field instanceof HTMLElement && field.closest("[inert]") !== null) field.blur();
    return () => {
      const now = document.activeElement;
      const lost = now === null || now === document.body || now.contains(field);
      if (lost && field instanceof HTMLElement) field.focus();
    };
  }, [frozen]);
};
