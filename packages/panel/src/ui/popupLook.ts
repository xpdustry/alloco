// The kit places the positioner inside a portal box that is 0px wide. An auto width would shrink
// the positioner, and the popup in it, to the popup's narrowest word.
export const POSITIONER =
  "isolate z-50 m-0 w-max overflow-visible border-0 bg-transparent p-0 outline-none";

export const TOOLTIP = {
  positioner: `${POSITIONER} pointer-events-none`,
  popup:
    "z-50 max-w-[min(20rem,var(--available-width))] origin-(--transform-origin) rounded-lg border border-foreground/10 bg-popover px-3 py-1.5 text-xs wrap-break-word text-popover-foreground shadow-md transition-none duration-(--duration-pop) motion-reduce:animate-none! data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-closed:fill-mode-forwards",
} as const;
