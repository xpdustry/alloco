import { useSyncExternalStore } from "react";

export const palettes = [
  { value: "obsidian", label: "Deep Obsidian" },
  { value: "bissap", label: "Bissap" },
  { value: "braise", label: "Braise" },
  { value: "lagune", label: "Lagune" },
] as const;

export type Palette = (typeof palettes)[number]["value"];
const key = "alloco_theme";
const paletteOf = (value: string | null | undefined) =>
  palettes.find((palette) => palette.value === value)?.value ?? "obsidian";

const currentPalette = () => paletteOf(document.documentElement.dataset["imprime"]);

const listeners = new Set<() => void>();
const subscribe = (notify: () => void) => {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
};

export const usePalette = () => useSyncExternalStore(subscribe, currentPalette);

export const applyPalette = (value: Palette) => {
  const root = document.documentElement;
  if (value === "obsidian") root.removeAttribute("data-imprime");
  else root.dataset["imprime"] = value;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = getComputedStyle(root).getPropertyValue("--background").trim();
  for (const notify of listeners) notify();
};

export const savePalette = (value: Palette) => {
  applyPalette(value);
  try {
    globalThis.localStorage.setItem(key, value);
  } catch {
    // The active document still keeps the choice when storage is disabled.
  }
};

export const syncPalette = () => {
  applyPalette(currentPalette());
  globalThis.addEventListener("storage", (event) => {
    if (event.key === key || event.key === null) applyPalette(paletteOf(event.newValue));
  });
};
