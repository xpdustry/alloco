import { Fragment, type ReactNode } from "react";

import { Button } from "./Button.tsx";
import { cn } from "./cn.ts";
import { Icon, type IconName } from "./Icons.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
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
  /** Makes the entry a toggle that says whether it is on. */
  readonly checked?: boolean;
  readonly disabled?: boolean;
  readonly reason?: string | null;
  /** Entries whose group differs from the one before them start after a separator. */
  readonly group?: string;
}

const triggerOf = (trigger: ReactNode, className: string | undefined, toolbar: boolean) =>
  trigger === undefined ? (
    <Button
      variant="ghost"
      size={toolbar ? "toolbar-icon" : "icon-sm"}
      className={cn(!toolbar && "pointer-coarse:size-10", className)}
    />
  ) : toolbar ? (
    <Button size="toolbar" className={className} />
  ) : (
    <button type="button" className={cn("focus-ring", className)} />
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
      {...(entry.checked === undefined
        ? {}
        : { role: "menuitemcheckbox", "aria-checked": entry.checked })}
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
      {entry.current === true || entry.checked === true ? (
        <Icon name="check" className="opacity-70" />
      ) : null}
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
  toolbar = false,
  className,
}: {
  readonly label: string;
  readonly icon?: IconName;
  readonly trigger?: ReactNode;
  readonly entries: ReadonlyArray<MenuEntry>;
  readonly toolbar?: boolean;
  readonly align?: "start" | "end";
  readonly className?: string | undefined;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger aria-label={label} render={triggerOf(trigger, className, toolbar)}>
        {trigger ?? <Icon name={icon} />}
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="w-auto min-w-44">
        {entries.map((entry, index) => (
          <Fragment key={entry.key}>
            {index > 0 && entry.group !== entries[index - 1]?.group ? (
              <DropdownMenuSeparator />
            ) : null}
            <Entry entry={entry} />
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
