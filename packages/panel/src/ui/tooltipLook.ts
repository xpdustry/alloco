export const TOOLTIP = {
  positioner:
    "isolate z-50 m-0 overflow-visible border-0 bg-transparent p-0 outline-none pointer-events-none",
  popup:
    "z-50 w-fit max-w-xs origin-(--transform-origin) rounded-lg border border-foreground/10 bg-popover px-3 py-1.5 text-xs wrap-anywhere text-popover-foreground shadow-md transition-none duration-(--duration-pop) motion-reduce:animate-none! data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-closed:fill-mode-forwards",
} as const;
