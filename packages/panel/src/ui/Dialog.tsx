import { useRef, type ReactNode } from "react";

import { autofocusIn } from "./autofocus.ts";
import { BottomSheet, SheetBody, usePhoneSheet } from "./BottomSheet.tsx";
import { InSheet } from "./DialogCancel.tsx";
import { holdTop } from "./holdTop.ts";
import { ScrollArea } from "./ScrollArea.tsx";
import {
  Dialog as Root,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./shadcn/dialog.tsx";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "./shadcn/sheet.tsx";

const WIDTHS = { center: "sm:max-w-lg", wide: "sm:max-w-3xl" } as const;

/**
 * Focuses the popup's `data-autofocus` field once open, else Base UI's default. React's `autoFocus`
 * focuses during commit, before Base UI records the opener, so closing would drop focus to the body.
 */
const useInitialFocus = () => {
  const popup = useRef<HTMLDivElement>(null);
  const initialFocus = () => autofocusIn(popup.current);
  return { ref: popup, initialFocus };
};

interface DialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  readonly side?: keyof typeof WIDTHS | "right";
  readonly dismissible?: boolean;
  /** Where focus lands on close, when the opener itself is gone or was not the right place. */
  readonly finalFocus?: (() => HTMLElement | boolean) | undefined;
}

function Drawer({
  title,
  description,
  children,
  footer,
  dismissible,
  finalFocus,
  phone,
}: DialogProps & { readonly phone: boolean }) {
  return (
    <SheetContent
      {...useInitialFocus()}
      finalFocus={finalFocus}
      showCloseButton={dismissible !== false}
      className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl"
    >
      <SheetHeader className="border-b pr-12">
        <SheetTitle className="wrap-anywhere">{title}</SheetTitle>
        {description === undefined ? null : (
          <SheetDescription className="wrap-anywhere">{description}</SheetDescription>
        )}
      </SheetHeader>
      <ScrollArea className="min-h-0 flex-1" viewportClassName="p-4">
        {children}
      </ScrollArea>
      {footer === undefined ? null : (
        <SheetFooter className="flex-row flex-wrap items-center justify-end border-t phone:[&_button]:grow">
          <InSheet value={phone}>{footer}</InSheet>
        </SheetFooter>
      )}
    </SheetContent>
  );
}

function Modal({
  title,
  description,
  children,
  footer,
  dismissible,
  side,
  finalFocus,
}: DialogProps) {
  const { ref: popupRef, initialFocus } = useInitialFocus();
  const ref = (dialog: HTMLDivElement | null) => {
    popupRef.current = dialog;
    return holdTop(dialog);
  };
  return (
    <DialogContent
      ref={ref}
      initialFocus={initialFocus}
      finalFocus={finalFocus}
      showCloseButton={dismissible !== false}
      className={`flex flex-col overflow-y-auto overscroll-contain transition-none ${WIDTHS[side === "wide" ? "wide" : "center"]}`}
    >
      <DialogHeader className="pr-8">
        <DialogTitle className="leading-snug wrap-anywhere">{title}</DialogTitle>
        {description === undefined ? null : (
          <DialogDescription className="wrap-anywhere">{description}</DialogDescription>
        )}
      </DialogHeader>
      <ScrollArea className="-mx-4 -my-2 min-h-0 flex-1" viewportClassName="px-4 py-2">
        {children}
      </ScrollArea>
      {footer === undefined ? null : (
        <DialogFooter className="flex-wrap sm:items-center">{footer}</DialogFooter>
      )}
    </DialogContent>
  );
}

export function Dialog(props: DialogProps) {
  const { open, onClose, side = "center", dismissible = true } = props;
  const { phone } = usePhoneSheet(open);
  if (phone && side !== "right") {
    return (
      <BottomSheet
        open={open}
        title={props.title}
        onClose={onClose}
        dismissible={dismissible}
        finalFocus={props.finalFocus}
      >
        <SheetBody description={props.description} footerless={props.footer == null}>
          {props.children}
        </SheetBody>
        {props.footer == null ? null : (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-4 pt-3 phone-sheet-bottom tight:not-focus-within:hidden [&_button]:min-h-11 [&_button]:grow [&>*]:grow">
            <InSheet value>{props.footer}</InSheet>
          </div>
        )}
      </BottomSheet>
    );
  }
  const onOpenChange = (next: boolean) => {
    if (!next && dismissible) onClose();
  };
  const body = { ...props, side, dismissible };
  return side === "right" ? (
    <Sheet open={open} onOpenChange={onOpenChange} disablePointerDismissal={!dismissible}>
      <Drawer {...body} phone={phone} />
    </Sheet>
  ) : (
    <Root open={open} onOpenChange={onOpenChange} disablePointerDismissal={!dismissible}>
      <Modal {...body} />
    </Root>
  );
}
