import { useSyncExternalStore } from "react";

let open = false;
const listeners = new Set<() => void>();

export const setPalette = (next: boolean) => {
  open = next;
  for (const notify of listeners) notify();
};

export const togglePalette = () => setPalette(!open);

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const usePaletteOpen = () => useSyncExternalStore(subscribe, () => open);
