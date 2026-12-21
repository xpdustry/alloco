"use client";

import { Command as CommandPrimitive } from "cmdk";
import { SearchIcon, CheckIcon } from "lucide-react";
import * as React from "react";

import { BottomSheet, usePhoneSheet } from "../BottomSheet.tsx";
import { cn } from "../cn.ts";
import { useScrollEdges } from "../scrollEdges.ts";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./dialog.tsx";
import { InputGroup, InputGroupAddon } from "./input-group.tsx";

function Command({ className, ...props }: React.ComponentProps<typeof CommandPrimitive>) {
  return (
    <CommandPrimitive
      data-slot="command"
      className={cn(
        "flex min-h-0 w-full flex-col overflow-hidden rounded-xl! bg-popover p-1 text-popover-foreground in-data-[slot=sheet-content]:flex-1 in-data-[slot=sheet-content]:rounded-none! in-data-[slot=sheet-content]:px-3 in-data-[slot=sheet-content]:pb-0",
        className,
      )}
      {...props}
    />
  );
}

function CommandDialog({
  title,
  description,
  children,
  open,
  onOpenChange,
  focusAfterRotation,
  returnFocus,
}: {
  title: string;
  description: string;
  children: React.ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  focusAfterRotation: () => HTMLElement | boolean;
  returnFocus?: () => HTMLElement | boolean;
}) {
  const { phone, rotated } = usePhoneSheet(open);
  const finalFocus = rotated ? focusAfterRotation : returnFocus;
  if (phone) {
    return (
      <BottomSheet
        open={open}
        title={title}
        onClose={() => onOpenChange(false)}
        description={description}
        finalFocus={finalFocus}
        size="search"
      >
        {children}
      </BottomSheet>
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        finalFocus={finalFocus}
        className="top-1/3 flex max-h-3/5 translate-y-0 overflow-hidden rounded-xl! p-0 phone:phone-dialog phone:-translate-y-1/2"
        showCloseButton={false}
      >
        <DialogHeader className="sr-only">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}

function CommandInput({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Input>) {
  return (
    <div data-slot="command-input-wrapper" className="p-1 pb-0 in-data-[slot=sheet-content]:pt-0">
      <InputGroup className="h-11 in-data-[slot=dialog-content]:h-9">
        <CommandPrimitive.Input
          data-slot="input-group-control"
          className={cn(
            "h-full min-w-0 flex-1 pr-2 text-base outline-hidden disabled:cursor-not-allowed disabled:opacity-50 in-data-[slot=sheet-content]:min-h-11 desk:in-data-[slot=dialog-content]:text-sm",
            className,
          )}
          {...props}
        />
        <InputGroupAddon>
          <SearchIcon className="size-4 shrink-0" />
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
}

/** Fades out towards an edge more results lie beyond; cmdk's sizer is its first child, so filtering re-checks the edges. */
function CommandList({
  className,
  ...props
}: Omit<React.ComponentProps<typeof CommandPrimitive.List>, "ref" | "onScroll">) {
  const edges = useScrollEdges("y");
  return (
    <CommandPrimitive.List
      data-slot="command-list"
      className={cn(
        "no-scrollbar max-h-72 min-h-0 scroll-py-1 overflow-x-hidden overflow-y-auto overscroll-contain outline-none in-data-[slot=sheet-content]:max-h-none in-data-[slot=sheet-content]:flex-1 in-data-[slot=sheet-content]:phone-sheet-bottom",
        edges.fade,
        className,
      )}
      {...props}
      ref={edges.watch}
      onScroll={edges.onScroll}
    />
  );
}

function CommandEmpty({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Empty>) {
  return (
    <CommandPrimitive.Empty
      data-slot="command-empty"
      className={cn("py-6 text-center text-sm", className)}
      {...props}
    />
  );
}

function CommandGroup({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Group>) {
  return (
    <CommandPrimitive.Group
      data-slot="command-group"
      className={cn(
        "overflow-hidden p-1 text-foreground **:[[cmdk-group-heading]]:px-2 **:[[cmdk-group-heading]]:py-1.5 **:[[cmdk-group-heading]]:text-xs **:[[cmdk-group-heading]]:font-medium **:[[cmdk-group-heading]]:text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

function CommandSeparator({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Separator>) {
  return (
    <CommandPrimitive.Separator
      data-slot="command-separator"
      className={cn("-mx-1 h-px bg-border", className)}
      {...props}
    />
  );
}

function CommandItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Item>) {
  return (
    <CommandPrimitive.Item
      data-slot="command-item"
      className={cn(
        "group/command-item relative flex cursor-default items-center gap-2 rounded-lg px-2 py-1.5 text-sm outline-hidden select-none data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50 pointer-coarse:min-h-11 data-selected:bg-muted data-selected:text-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 data-selected:*:[svg]:text-foreground",
        className,
      )}
      {...props}
    >
      {children}
      <CheckIcon className="ml-auto opacity-0 group-has-data-[slot=command-shortcut]/command-item:hidden group-data-[checked=true]/command-item:opacity-100" />
    </CommandPrimitive.Item>
  );
}

export {
  Command,
  CommandDialog,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandSeparator,
};
