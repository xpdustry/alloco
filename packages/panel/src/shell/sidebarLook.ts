export const NAV_BUTTON = {
  base: "peer/menu-button group/menu-button relative flex w-full items-center gap-2 overflow-hidden rounded-md p-2 text-left text-sm focus-ring-inset transition-[height,background-color,color] group-has-data-[sidebar=menu-action]/menu-item:pr-8 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground active:bg-sidebar-accent active:text-sidebar-accent-foreground motion-reduce:transition-none pointer-coarse:group-has-data-[sidebar=menu-action]/menu-item:w-[calc(100%-2.75rem)] pointer-coarse:group-has-data-[sidebar=menu-action]/menu-item:pr-2 data-active:bg-sidebar-accent data-active:text-sidebar-accent-foreground data-active:before:pip [&_svg]:size-4 [&_svg]:shrink-0 [&>span:last-child]:truncate",
  default: "h-8 pointer-coarse:h-11",
  large: "h-12",
} as const;
