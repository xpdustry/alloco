import { Drawer } from "@base-ui/react/drawer";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useShell } from "../navigation/shell.ts";
import { autofocusIn } from "./autofocus.ts";
import { useBackClose } from "./backClose.ts";
import { Button } from "./Button.tsx";
import { cn } from "./cn.ts";
import { Icon } from "./Icons.tsx";
import { ScrollArea } from "./ScrollArea.tsx";

/** Choose the surface at open so rotating a phone preserves the draft, focus and scroll. */
export const usePhoneSheet = (open: boolean) => {
  const mobile = useShell() === "phone";
  const [surface, setSurface] = useState({ open, phone: mobile });
  // Keep the portal mounted through its exit and focus restoration as well.
  if (surface.open !== open) setSurface({ open, phone: open ? mobile : surface.phone });
  return { phone: surface.phone, rotated: surface.phone !== mobile };
};

export function SheetBody({
  description,
  footerless = false,
  children,
}: {
  readonly description?: ReactNode;
  readonly footerless?: boolean;
  readonly children: ReactNode;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- keep the focused field in view when the keyboard shrinks the scroll area after focus.
  useEffect(() => {
    const body = viewport.current;
    if (!body) return;
    let height = body.clientHeight;
    const observer = new ResizeObserver(() => {
      const previous = height;
      height = body.clientHeight;
      const field = document.activeElement;
      if (height >= previous || !body.contains(field) || !(field instanceof HTMLElement)) return;
      const box = field.getBoundingClientRect();
      const bounds = body.getBoundingClientRect();
      if (box.bottom > bounds.bottom - 6 || box.top < bounds.top + 6) {
        body.scrollTop += box.top - bounds.top - (height - box.height) / 2;
      }
    });
    observer.observe(body);
    return () => observer.disconnect();
  }, []);
  return (
    <ScrollArea
      viewportRef={viewport}
      viewportClassName={cn(
        "overscroll-contain px-4 pt-1 [&_[data-slot=input-group]]:min-h-10 [&_[data-slot=input]]:min-h-10 [&_[data-slot=select-trigger]]:min-h-10 [&_textarea]:text-base",
        footerless ? "phone-sheet-bottom" : "pb-4",
      )}
    >
      {description === undefined ? null : (
        <Drawer.Description className="mb-4 text-sm leading-5 wrap-anywhere text-muted-foreground last:mb-0">
          {description}
        </Drawer.Description>
      )}
      {children}
    </ScrollArea>
  );
}

export function BottomSheet({
  title,
  open,
  onClose,
  afterClose,
  finalFocus,
  description,
  confirmClose,
  dismissible = true,
  closeLabel = "Close",
  size = "content",
  children,
}: {
  readonly title: ReactNode;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly afterClose?: () => void;
  readonly finalFocus?: (() => HTMLElement | boolean) | undefined;
  readonly description?: string;
  readonly confirmClose?: (() => void) | undefined;
  readonly dismissible?: boolean;
  readonly closeLabel?: string;
  readonly size?: "content" | "search";
  readonly children: ReactNode;
}) {
  const popup = useRef<HTMLDivElement>(null);
  const actions = useBackClose<Drawer.Root.Actions>(open);
  return (
    <Drawer.Root
      open={open}
      actionsRef={actions}
      swipeDirection="down"
      disablePointerDismissal={!dismissible}
      onOpenChange={(next, details) => {
        if (next) return;
        if (!dismissible || confirmClose) {
          details.cancel();
          if (dismissible) confirmClose?.();
          return;
        }
        onClose();
      }}
      onOpenChangeComplete={(next) => {
        if (!next) afterClose?.();
      }}
    >
      <Drawer.Portal>
        <Drawer.Backdrop className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs transition-opacity duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0 motion-reduce:transition-none starting:opacity-0" />
        <Drawer.Viewport className="fixed inset-x-0 phone-sheet-viewport z-50 flex items-end">
          <Drawer.Popup
            ref={popup}
            inert={!open}
            data-slot="sheet-content"
            data-side="bottom"
            finalFocus={finalFocus}
            initialFocus={() => {
              const field = autofocusIn(popup.current);
              if (field) return field;
              // Let keyboard users scroll long reference sheets immediately.
              const body = popup.current?.querySelector<HTMLElement>(
                '[data-slot="scroll-area-viewport"]',
              );
              return body && body.scrollHeight > body.clientHeight ? body : popup.current;
            }}
            className={cn(
              "flex max-h-full w-full phone-sheet flex-col overflow-hidden rounded-t-3xl border-t bg-popover text-sm text-popover-foreground shadow-lg outline-none",
              size === "search" && "phone-sheet-search",
            )}
          >
            <header
              data-base-ui-swipe-ignore={dismissible ? undefined : ""}
              className="shrink-0 touch-none px-4 pt-2 select-none tight:not-focus-within:hidden"
            >
              <div
                aria-hidden
                className={cn(
                  "mx-auto h-1 w-9 rounded-full bg-foreground/25",
                  !dismissible && "invisible",
                )}
              />
              <div className="flex min-h-11 items-center gap-2">
                <Drawer.Title className="my-1.5 line-clamp-2 min-w-0 flex-1 text-base font-semibold wrap-anywhere">
                  {title}
                </Drawer.Title>
                {dismissible ? (
                  <Drawer.Close
                    aria-label={closeLabel}
                    render={<Button size="toolbar-icon" variant="ghost" className="-mr-1" />}
                  >
                    <Icon name="close" />
                  </Drawer.Close>
                ) : null}
              </div>
              {description ? (
                <Drawer.Description className="sr-only">{description}</Drawer.Description>
              ) : null}
            </header>
            <Drawer.Content
              data-base-ui-swipe-ignore=""
              className={cn(
                "flex min-h-0 flex-auto",
                size === "search" ? "search-body" : "flex-col",
              )}
            >
              {children}
            </Drawer.Content>
          </Drawer.Popup>
        </Drawer.Viewport>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
