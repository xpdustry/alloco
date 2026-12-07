import { useRef } from "react";

/** Marks a row's Remove button, which takes focus when a row before it goes. */
export const REMOVE_MARK = { "data-row-remove": "" } as const;

/** Moves focus to the Remove button now at a removed row's place, or the Add button once none is left. */
export const useRowFocus = () => {
  const list = useRef<HTMLUListElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const removed = (index: number) =>
    requestAnimationFrame(() => {
      const buttons = [
        ...(list.current?.querySelectorAll<HTMLButtonElement>("[data-row-remove]") ?? []),
      ];
      (buttons[Math.min(index, buttons.length - 1)] ?? add.current)?.focus();
    });
  return { list, add, removed };
};
