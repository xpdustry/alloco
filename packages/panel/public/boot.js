// Runs before the stylesheet paints, even on a slow app load. The panel's content security policy
// requires an external script.

// Restore the theme.
try {
  const saved = localStorage.getItem("alloco_theme");
  if (saved && saved !== "obsidian") document.documentElement.dataset.imprime = saved;
} catch {
  // Storage can be disabled.
}

// Pick the shell: phone chrome on a narrow screen or a short touchscreen (a phone on its side),
// the desktop sidebar otherwise. CSS reads it through `phone:` and `desk:`, React through useShell.
// An iPad and a touch laptop stay desktop.
{
  const phone = globalThis.matchMedia?.(
    "(width < 48rem), ((height < 31.25rem) and (pointer: coarse))",
  );
  const root = document.documentElement;
  // Hold the shell while someone types: a keyboard that shrinks the viewport must not swap it mid-word.
  const typing = () => {
    const field = document.activeElement;
    if (!(field instanceof HTMLElement)) return false;
    if (field.isContentEditable || field instanceof HTMLTextAreaElement) return true;
    if (field instanceof HTMLSelectElement) return true;
    return (
      field instanceof HTMLInputElement &&
      !/^(?:button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/u.test(field.type)
    );
  };
  const apply = () => {
    if (root.dataset.shell !== undefined && typing()) return;
    const shell = phone?.matches ? "phone" : "desktop";
    if (root.dataset.shell !== shell) root.dataset.shell = shell;
  };
  apply();
  phone?.addEventListener("change", apply);
  globalThis.addEventListener("resize", apply);
  // Focus has moved on once this task ends: typing into the next field keeps the hold.
  document.addEventListener("focusout", () => setTimeout(apply));
}
