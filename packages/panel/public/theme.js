// Restore the background before the stylesheet paints, even on a slow app load.
// The panel's content security policy requires an external script.
try {
  const saved = localStorage.getItem("alloco:theme");
  if (saved && saved !== "obsidian") document.documentElement.dataset.imprime = saved;
} catch {
  // Storage can be disabled.
}
