const FOCUSABLE = "input,textarea,select,button,[contenteditable=true],[tabindex]";

/**
 * The field marked `data-autofocus` in a popup. A mark on a wrapper, such as the field a problem
 * names, means its first field.
 */
export const autofocusIn = (popup: HTMLElement | null): HTMLElement | null => {
  const marked = popup?.querySelector<HTMLElement>("[data-autofocus]") ?? null;
  return marked === null || marked.matches(FOCUSABLE)
    ? marked
    : (marked.querySelector<HTMLElement>(FOCUSABLE) ?? marked);
};
