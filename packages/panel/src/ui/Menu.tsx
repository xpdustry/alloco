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
          <DropdownMenuItem
            key={entry.key}
            disabled={entry.disabled}
            variant={entry.danger === true ? "destructive" : "default"}
            onClick={entry.onSelect}
          >
            {entry.icon === undefined ? null : <Icon name={entry.icon} />}
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{entry.label}</span>
              {entry.disabled === true && entry.reason ? (
                <span className="max-w-64 text-xs text-muted-foreground">{entry.reason}</span>
              ) : null}
            </span>
            {entry.current === true ? <Icon name="check" className="opacity-70" /> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
