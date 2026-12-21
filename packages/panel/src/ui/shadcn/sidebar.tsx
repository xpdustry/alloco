"use client";

import { Drawer } from "@base-ui/react/drawer";
import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import { PanelLeftIcon } from "lucide-react";
import * as React from "react";
import { createPortal } from "react-dom";

import { useShell } from "../../navigation/shell.ts";
import { useBackClose } from "../backClose.ts";
import { cn } from "../cn.ts";
import { useFlag } from "../useFlag.ts";
import { Button } from "./button.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip.tsx";

const SIDEBAR_WIDTH = "16rem";
const SIDEBAR_WIDTH_MOBILE = "18rem";
const SIDEBAR_WIDTH_ICON = "3rem";
const SIDEBAR_KEYBOARD_SHORTCUT = "b";

type SidebarContextProps = {
  state: "expanded" | "collapsed";
  open: boolean;
  swipeTarget: HTMLSpanElement | null;
  setSwipeTarget: (target: HTMLSpanElement | null) => void;
  openMobile: boolean;
  setOpenMobile: (open: boolean) => void;
  isMobile: boolean;
  toggleSidebar: () => void;
};

const SidebarContext = React.createContext<SidebarContextProps | null>(null);

type CustomProperties = React.CSSProperties & Record<`--${string}`, string>;

const MOBILE_STYLE: CustomProperties = { "--sidebar-width": SIDEBAR_WIDTH_MOBILE };

const useSidebar = () => {
  const context = React.useContext(SidebarContext);
  if (!context) {
    throw new Error("useSidebar must be used within a SidebarProvider.");
  }

  return context;
};

/**
 * While `drilled`, Settings holds the sidebar's slot: it opens whole whatever the rail was, and
 * Ctrl+B slides it off-canvas rather than down to icons. The rail is as it was once it is left.
 */
function SidebarProvider({
  defaultOpen = true,
  drilled = false,
  className,
  style,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  defaultOpen?: boolean;
  drilled?: boolean;
}) {
  const isMobile = useShell() === "phone";
  const [swipeTarget, setSwipeTarget] = React.useState<HTMLSpanElement | null>(null);
  const [openMobile, setOpenMobile] = React.useState(false);

  const [railOpen, toggleRail] = useFlag("alloco_sidebar", defaultOpen);
  const [away, setAway] = React.useState(false);
  if (!drilled && away) setAway(false);
  const open = drilled ? !away : railOpen;
  const toggleSidebar = () => {
    if (isMobile) setOpenMobile((open) => !open);
    else if (drilled) setAway((away) => !away);
    else toggleRail();
  };

  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- listens for the window-wide ⌘B / Ctrl+B shortcut while the sidebar is mounted.
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === SIDEBAR_KEYBOARD_SHORTCUT && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        toggleSidebar();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [toggleSidebar]);

  const state = open ? "expanded" : "collapsed";

  const contextValue: SidebarContextProps = {
    state,
    open,
    isMobile,
    swipeTarget,
    setSwipeTarget,
    openMobile,
    setOpenMobile,
    toggleSidebar,
  };

  const wrapperStyle: CustomProperties = {
    "--sidebar-width": SIDEBAR_WIDTH,
    "--sidebar-width-icon": SIDEBAR_WIDTH_ICON,
    ...style,
  };

  return (
    <SidebarContext.Provider value={contextValue}>
      <div
        data-slot="sidebar-wrapper"
        style={wrapperStyle}
        className={cn(
          "group/sidebar-wrapper flex min-h-svh w-full has-data-[variant=inset]:bg-sidebar",
          className,
        )}
        {...props}
      >
        {children}
      </div>
    </SidebarContext.Provider>
  );
}

// A native fling from the menu button can consume the first tap inside the drawer.
// React's passive touch listeners cannot cancel it. Leave the scrollable list alone.
const claimMenuDrag = (element: HTMLElement | null) => {
  if (!element) return;
  const claim = (event: TouchEvent) => {
    if (event.cancelable && event.touches.length === 1) event.preventDefault();
  };
  element.addEventListener("touchmove", claim, { passive: false });
  return () => element.removeEventListener("touchmove", claim);
};

function Sidebar({
  side = "left",
  variant = "sidebar",
  collapsible = "offcanvas",
  className,
  children,
  dir,
  ...props
}: React.ComponentProps<"div"> & {
  side?: "left" | "right";
  variant?: "sidebar" | "floating" | "inset";
  collapsible?: "offcanvas" | "icon";
}) {
  const { isMobile, state, openMobile, setOpenMobile, swipeTarget } = useSidebar();
  const inset = variant === "floating" || variant === "inset";
  const drawerActions = useBackClose<Drawer.Root.Actions>(isMobile && openMobile);

  if (isMobile) {
    return (
      <Drawer.Root
        open={openMobile}
        onOpenChange={setOpenMobile}
        actionsRef={drawerActions}
        swipeDirection={side}
      >
        {/* Keep swipe-open on the trigger so the screen edge stays free for taps, scrolling and Back. */}
        {swipeTarget &&
          createPortal(
            <Drawer.SwipeArea
              ref={claimMenuDrag}
              render={<span />}
              className="absolute inset-0"
              onClick={() => setOpenMobile(true)}
            />,
            swipeTarget,
          )}
        <Drawer.Portal>
          <Drawer.Backdrop className="fixed inset-0 z-50 bg-black/45 phone-sidebar-backdrop" />
          <Drawer.Viewport className="fixed inset-0 z-50 flex px-safe">
            <Drawer.Popup
              {...props}
              dir={dir}
              data-sidebar="sidebar"
              data-slot="sidebar"
              data-mobile="true"
              data-side={side}
              className={cn(
                "flex h-full w-(--sidebar-width) max-w-[calc(100%-2.75rem)] phone-sidebar flex-col bg-sidebar text-sm text-sidebar-foreground shadow-lg outline-none",
                side === "left" ? "border-r" : "ml-auto border-l",
              )}
              style={MOBILE_STYLE}
            >
              <Drawer.Title className="sr-only">Sidebar</Drawer.Title>
              {children}
            </Drawer.Popup>
          </Drawer.Viewport>
        </Drawer.Portal>
      </Drawer.Root>
    );
  }

  return (
    <div
      className={cn(
        "group peer hidden text-sidebar-foreground desk:block",
        variant === "inset" ? "[--sidebar-rail-inset:1rem]" : "[--sidebar-rail-inset:0.5rem]",
      )}
      data-state={state}
      data-collapsible={state === "collapsed" ? collapsible : ""}
      data-variant={variant}
      data-side={side}
      data-slot="sidebar"
    >
      <div
        data-slot="sidebar-gap"
        className={cn(
          "relative w-(--sidebar-width) bg-transparent transition-[width] duration-250 ease-out group-data-[state=collapsed]:delay-35 motion-reduce:transition-none motion-reduce:delay-0",
          "group-data-[collapsible=offcanvas]:w-0",
          "group-data-[side=right]:rotate-180",
          inset
            ? "group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4)))]"
            : "group-data-[collapsible=icon]:w-(--sidebar-width-icon)",
        )}
      />
      <div
        data-slot="sidebar-container"
        data-side={side}
        className={cn(
          "absolute inset-y-0 z-10 hidden w-(--sidebar-width) transition-[left,right,width] duration-250 ease-out group-data-[state=collapsed]:delay-35 data-[side=left]:left-0 data-[side=left]:group-data-[collapsible=offcanvas]:left-[calc(var(--sidebar-width)*-1)] data-[side=right]:right-0 data-[side=right]:group-data-[collapsible=offcanvas]:right-[calc(var(--sidebar-width)*-1)] motion-reduce:transition-none motion-reduce:delay-0 desk:flex",
          variant === "inset"
            ? "overflow-clip p-2 group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4)))] group-data-[collapsible=icon]:px-0"
            : variant === "floating"
              ? "p-2 group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4))+2px)]"
              : "group-data-[collapsible=icon]:w-(--sidebar-width-icon) group-data-[side=left]:border-r group-data-[side=right]:border-l",
          className,
        )}
        {...props}
      >
        <div
          data-sidebar="sidebar"
          data-slot="sidebar-inner"
          className={cn(
            // Reveal full-width labels through the opening frame, without reflowing them at each width.
            variant === "inset" &&
              "group-data-[state=expanded]:min-w-[calc(var(--sidebar-width)-(--spacing(4)))]",
            "flex size-full flex-col bg-sidebar group-data-[variant=floating]:rounded-lg group-data-[variant=floating]:shadow-sm group-data-[variant=floating]:ring-1 group-data-[variant=floating]:ring-sidebar-border",
          )}
        >
          {children}
        </div>
      </div>
    </div>
  );
}

function SidebarTrigger({ className, onClick, ...props }: React.ComponentProps<typeof Button>) {
  const { toggleSidebar, isMobile, openMobile, open, setSwipeTarget } = useSidebar();

  return (
    <Button
      aria-expanded={isMobile ? openMobile : open}
      data-sidebar="trigger"
      data-slot="sidebar-trigger"
      variant="ghost"
      size="icon-sm"
      className={cn(isMobile && "relative", className)}
      onClick={(event) => {
        onClick?.(event);
        toggleSidebar();
      }}
      {...props}
    >
      {isMobile ? <span ref={setSwipeTarget} className="absolute inset-0" /> : null}
      <PanelLeftIcon />
      <span className="sr-only">Toggle Sidebar</span>
    </Button>
  );
}

function SidebarInset({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-inset"
      className={cn(
        "relative flex w-full flex-1 flex-col bg-background desk:peer-data-[variant=inset]:m-2 desk:peer-data-[variant=inset]:ml-0 desk:peer-data-[variant=inset]:rounded-xl desk:peer-data-[variant=inset]:shadow-sm desk:peer-data-[variant=inset]:ring-1 desk:peer-data-[variant=inset]:ring-foreground/6 desk:peer-data-[variant=inset]:peer-data-[collapsible=offcanvas]:ml-2",
        className,
      )}
      {...props}
    />
  );
}

function SidebarHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-header"
      data-sidebar="header"
      className={cn(
        "flex flex-col gap-2 p-2 group-data-[collapsible=icon]:px-(--sidebar-rail-inset)",
        className,
      )}
      {...props}
    />
  );
}

function SidebarFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-footer"
      data-sidebar="footer"
      className={cn("flex flex-col gap-2 p-2 group-data-[collapsible=icon]:px-0", className)}
      {...props}
    />
  );
}

function SidebarContent({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-content"
      data-sidebar="content"
      className={cn(
        "no-scrollbar flex min-h-0 flex-1 flex-col gap-0 overflow-auto group-data-[collapsible=icon]:overflow-x-hidden",
        className,
      )}
      {...props}
    />
  );
}

function SidebarGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-group"
      data-sidebar="group"
      className={cn(
        "relative flex w-full min-w-0 flex-col p-2 group-data-[collapsible=icon]:px-0",
        className,
      )}
      {...props}
    />
  );
}

function SidebarGroupLabel({
  className,
  render,
  ...props
}: useRender.ComponentProps<"div"> & React.ComponentProps<"div">) {
  return useRender({
    defaultTagName: "div",
    props: mergeProps<"div">(
      {
        className: cn(
          "flex h-8 shrink-0 items-center justify-between rounded-md pr-0.5 pl-2 text-xs font-medium text-sidebar-foreground/70 focus-ring-inset transition-[height,opacity] duration-250 ease-out group-data-[collapsible=icon]:pointer-events-none group-data-[collapsible=icon]:h-0 group-data-[collapsible=icon]:pl-6 group-data-[collapsible=icon]:opacity-0 motion-reduce:transition-none pointer-coarse:h-11 pointer-coarse:pr-1 desk:overflow-clip [&>svg]:size-4 [&>svg]:shrink-0",
          className,
        ),
      },
      props,
    ),
    render,
    state: {
      slot: "sidebar-group-label",
      sidebar: "group-label",
    },
  });
}

function SidebarGroupAction({
  className,
  render,
  ...props
}: useRender.ComponentProps<"button"> & React.ComponentProps<"button">) {
  return useRender({
    defaultTagName: "button",
    props: mergeProps<"button">(
      {
        className: cn(
          "relative mb-1 flex size-6 shrink-0 items-center justify-center self-end rounded-md p-0 text-sidebar-foreground focus-ring-inset group-data-[collapsible=icon]:hidden after:absolute after:-inset-1 after:hidden hover:bg-sidebar-accent hover:text-sidebar-accent-foreground motion-safe:transition-transform pointer-coarse:mb-0 pointer-coarse:size-9 pointer-coarse:self-center pointer-coarse:after:block [&>svg]:size-4 [&>svg]:shrink-0",
          className,
        ),
      },
      props,
    ),
    render,
    state: {
      slot: "sidebar-group-action",
      sidebar: "group-action",
    },
  });
}

function SidebarGroupContent({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-group-content"
      data-sidebar="group-content"
      className={cn("w-full text-sm", className)}
      {...props}
    />
  );
}

function SidebarMenu({ className, ...props }: React.ComponentProps<"ul">) {
  return (
    <ul
      data-slot="sidebar-menu"
      data-sidebar="menu"
      className={cn("flex w-full min-w-0 flex-col gap-1", className)}
      {...props}
    />
  );
}

function SidebarMenuItem({ className, ...props }: React.ComponentProps<"li">) {
  return (
    <li
      data-slot="sidebar-menu-item"
      data-sidebar="menu-item"
      className={cn("group/menu-item relative", className)}
      {...props}
    />
  );
}

const sidebarMenuButtonVariants = cva(
  "peer/menu-button group/menu-button relative flex w-full items-center gap-2 overflow-hidden rounded-md p-2 text-left text-sm focus-ring-inset transition-[height,background-color,color] group-has-data-[sidebar=menu-action]/menu-item:pr-8 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground active:bg-sidebar-accent active:text-sidebar-accent-foreground disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 motion-reduce:transition-none pointer-coarse:group-has-data-[sidebar=menu-action]/menu-item:w-[calc(100%-2.75rem)] pointer-coarse:group-has-data-[sidebar=menu-action]/menu-item:pr-2 data-open:hover:bg-sidebar-accent data-open:hover:text-sidebar-accent-foreground data-active:bg-sidebar-accent data-active:text-sidebar-accent-foreground data-active:before:pip [&_svg]:size-4 [&_svg]:shrink-0 [&>span:last-child]:truncate",
  {
    variants: {
      variant: {
        default: "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
        outline:
          "bg-background shadow-[0_0_0_1px_var(--sidebar-border)] hover:bg-sidebar-accent hover:text-sidebar-accent-foreground hover:shadow-[0_0_0_1px_var(--sidebar-accent)]",
      },
      size: {
        default: "h-8 text-sm pointer-coarse:h-11",
        sm: "h-7 text-xs pointer-coarse:h-11",
        lg: "h-12 text-sm",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

function SidebarMenuButton({
  render,
  isActive = false,
  variant = "default",
  size = "default",
  tooltip,
  className,
  ...props
}: useRender.ComponentProps<"button"> &
  React.ComponentProps<"button"> & {
    isActive?: boolean;
    tooltip?: string | React.ComponentProps<typeof TooltipContent>;
  } & VariantProps<typeof sidebarMenuButtonVariants>) {
  const { isMobile, state } = useSidebar();
  const comp = useRender({
    defaultTagName: "button",
    props: mergeProps<"button">(
      {
        className: cn(sidebarMenuButtonVariants({ variant, size }), className),
      },
      props,
    ),
    render: !tooltip ? render : <TooltipTrigger render={render} />,
    state: {
      slot: "sidebar-menu-button",
      sidebar: "menu-button",
      size,
      active: isActive,
    },
  });

  if (!tooltip) {
    return comp;
  }

  if (typeof tooltip === "string") {
    tooltip = {
      children: tooltip,
    };
  }

  // Only the rail needs its names spelled out. An unseen tooltip would still take the next Escape.
  return (
    <Tooltip disabled={state !== "collapsed" || isMobile}>
      {comp}
      <TooltipContent side="right" align="center" {...tooltip} />
    </Tooltip>
  );
}

function SidebarMenuAction({
  className,
  render,
  showOnHover = false,
  ...props
}: useRender.ComponentProps<"button"> &
  React.ComponentProps<"button"> & {
    showOnHover?: boolean;
  }) {
  return useRender({
    defaultTagName: "button",
    props: mergeProps<"button">(
      {
        className: cn(
          "absolute top-1 right-1 flex aspect-square w-6 items-center justify-center rounded-md p-0 text-sidebar-foreground focus-ring-inset group-data-[collapsible=icon]:hidden peer-hover/menu-button:text-sidebar-accent-foreground peer-data-[size=lg]/menu-button:top-2 peer-data-[size=sm]/menu-button:top-0.5 after:absolute after:-inset-2.5 after:hidden hover:bg-sidebar-accent hover:text-sidebar-accent-foreground motion-safe:transition-transform pointer-coarse:top-1! pointer-coarse:right-1 pointer-coarse:size-9 pointer-coarse:after:-inset-1 pointer-coarse:after:block [&>svg]:size-4 [&>svg]:shrink-0",
          showOnHover &&
            "group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100 peer-data-active/menu-button:text-sidebar-accent-foreground aria-expanded:opacity-100 desk:pointer-fine:opacity-0",
          className,
        ),
      },
      props,
    ),
    render,
    state: {
      slot: "sidebar-menu-action",
      sidebar: "menu-action",
    },
  });
}

function SidebarMenuBadge({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-menu-badge"
      data-sidebar="menu-badge"
      className={cn(
        "pointer-events-none absolute right-1 flex h-5 min-w-5 items-center justify-center rounded-md px-1 text-xs font-medium text-sidebar-foreground tabular-nums select-none group-data-[collapsible=icon]:hidden peer-hover/menu-button:text-sidebar-accent-foreground peer-data-[size=default]/menu-button:top-1.5 peer-data-[size=lg]/menu-button:top-2.5 peer-data-[size=sm]/menu-button:top-1 peer-data-active/menu-button:text-sidebar-accent-foreground pointer-coarse:peer-data-[size=default]/menu-button:top-3",
        className,
      )}
      {...props}
    />
  );
}

export {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
};
