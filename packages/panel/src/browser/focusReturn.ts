const FORM = "form[data-unsaved-form]";
const PILL = "[data-unsaved-pill]";

const isLost = (field: HTMLElement | null, within: Element | null) => {
  const now = document.activeElement;
  return (
    now === null ||
    now === document.body ||
    within?.contains(now) === true ||
    (field !== null && now.contains(field))
  );
};

const watchInert = (root: Element, changed: (inert: boolean, target: Element) => void) => {
  const observer = new MutationObserver((changes) => {
    for (const { target, attributeName } of changes)
      if (attributeName === "inert" && target instanceof Element)
        changed(target.hasAttribute("inert"), target);
  });
  observer.observe(root, { attributes: true, attributeFilter: ["inert"], subtree: true });
  return () => observer.disconnect();
};

/** Takes focus from the field a form was sent from, as Safari types into an inert one, then gives it back. */
export const returnFocusToForm = (form: Element) => {
  let field: HTMLElement | null = null;
  return watchInert(form, (inert, target) => {
    if (target !== form) return;
    const focused = document.activeElement;
    if (inert) {
      field = focused instanceof HTMLElement && form.contains(focused) ? focused : null;
      field?.blur();
    } else if (field !== null && isLost(field, null)) field.focus();
  });
};

/** Hands focus from the pill back to the field edited last, or else to where it came from. */
export const returnFocusFromPill = (frame: HTMLElement) => {
  let edited: HTMLElement | null = null;
  let before: HTMLElement | null = null;
  const onInput = ({ target }: Event) => {
    if (target instanceof HTMLElement && target.closest(FORM) !== null) edited = target;
  };
  const onFocus = ({ target, relatedTarget }: FocusEvent) => {
    const pill = target instanceof Element ? target.closest(PILL) : null;
    if (pill !== null && relatedTarget instanceof HTMLElement && !pill.contains(relatedTarget))
      before = relatedTarget;
  };
  document.addEventListener("input", onInput);
  frame.addEventListener("focusin", onFocus);
  const stop = watchInert(frame, (inert, pill) => {
    if (!inert || !pill.matches(PILL)) return;
    const back = before === null ? null : (edited ?? before);
    before = null;
    edited = null;
    if (back?.isConnected === true && isLost(null, pill)) back.focus();
  });
  return () => {
    stop();
    document.removeEventListener("input", onInput);
    frame.removeEventListener("focusin", onFocus);
  };
};

/** Goes to what holds a form back: a field to correct, else an alert or what is said at its foot. */
export const showUnsavedForm = (name: string) => {
  const form = document.querySelector<HTMLElement>(`${FORM}[aria-label="${CSS.escape(name)}"]`);
  const target =
    form?.querySelector<HTMLElement>("[aria-invalid=true]") ??
    form?.querySelector<HTMLElement>("[role=alert][tabindex],[data-form-notice]:not(:empty)") ??
    form;
  target?.scrollIntoView({ block: target === form ? "start" : "center" });
  target?.focus({ preventScroll: true });
};
