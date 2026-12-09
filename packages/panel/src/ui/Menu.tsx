import type { ReactNode } from "react";

import { Button } from "./Button.tsx";
import { cn } from "./cn.ts";
import { Icon, type IconName } from "./Icons.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./shadcn/dropdown-menu.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./shadcn/tooltip.tsx";

export interface MenuEntry {
  readonly key: string;
  readonly label: ReactNode;
  readonly icon?: IconName;
  readonly onSelect: () => void;
  readonly danger?: boolean;
  readonly current?: boolean;
  readonly disabled?: boolean;
  readonly reason?: string | null;
}

const triggerOf = (trigger: ReactNode, className: string | undefined) =>
  trigger === undefined ? (
    <Button variant="ghost" size="icon-sm" className={className} />
  ) : (
    <button
      type="button"
      className={cn("outline-none focus-visible:ring-2 focus-visible:ring-ring", className)}
    />
  );

/** A disabled entry says why on hover and focus (and inline on touch devices where hover is unavailable). */
function Entry({ entry }: { readonly entry: MenuEntry }) {
  const blocked = entry.disabled === true && entry.reason ? entry.reason : null;
  const item = (
    <DropdownMenuItem
      disabled={entry.disabled}
      aria-description={blocked ?? undefined}
      variant={entry.danger === true ? "destructive" : "default"}
      onClick={entry.onSelect}
    >
      {entry.icon === undefined ? null : <Icon name={entry.icon} />}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{entry.label}</span>
        {blocked === null ? null : (
          <span className="hidden text-xs font-normal whitespace-normal text-muted-foreground [@media(hover:none)]:block">
            {blocked}
          </span>
        )}
      </span>
      {entry.current === true ? <Icon name="check" className="opacity-70" /> : null}
    </DropdownMenuItem>
  );
  if (blocked === null) return item;
  return (
    <Tooltip>
      {/* A disabled item ignores the pointer: its wrapper takes the hover. */}
      <TooltipTrigger render={<div />}>{item}</TooltipTrigger>
      <TooltipContent side="left" className="max-w-64">
        {blocked}
      </TooltipContent>
    </Tooltip>
  );
}

export function Menu({
  label,
  icon = "more",
  trigger,
  entries,
  align = "start",
  className,
}: {
  readonly label: string;
  readonly icon?: IconName;
  readonly trigger?: ReactNode;
  readonly entries: ReadonlyArray<MenuEntry>;
  readonly align?: "start" | "end";
  readonly className?: string | undefined;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger aria-label={label} render={triggerOf(trigger, className)}>
        {trigger ?? <Icon name={icon} />}
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="w-auto min-w-44">
        {entries.map((entry) => (
          <Entry key={entry.key} entry={entry} />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
