import { LayoutGrid, List } from "lucide-react";
import { useState, type Ref } from "react";

import { cn } from "./cn.ts";
import { Button } from "./shadcn/button.tsx";
import { Tooltip } from "./Tooltip.tsx";

type View = "cards" | "list" | "table";

export const useViewPreference = <T extends View>(key: string, fallback: T, alternate: T) => {
  const [value, setValue] = useState<T>(() => {
    try {
      return globalThis.localStorage.getItem(key) === alternate ? alternate : fallback;
    } catch {
      return fallback;
    }
  });
  const select = (next: T) => {
    setValue(next);
    try {
      globalThis.localStorage.setItem(key, next);
    } catch {}
  };
  return [value, select] as const;
};

export function ViewPicker<T extends "list" | "table">({
  label,
  alternative,
  value,
  onChange,
  className,
  ref,
}: {
  readonly label: string;
  readonly alternative: T;
  readonly value: "cards" | T;
  readonly onChange: (value: "cards" | T) => void;
  readonly className?: string;
  readonly ref?: Ref<HTMLDivElement>;
}) {
  const views = [
    { id: "cards", title: "Card view", Icon: LayoutGrid },
    { id: alternative, title: alternative === "list" ? "List view" : "Table view", Icon: List },
  ] as const;
  return (
    <div
      ref={ref}
      role="group"
      aria-label={label}
      className={cn(
        "flex shrink-0 items-center gap-0.5 rounded-lg border bg-card p-0.5 any-pointer-coarse:gap-2",
        className,
      )}
    >
      {views.map(({ id, title, Icon }) => (
        <Tooltip key={id} content={title}>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={title}
            aria-pressed={value === id}
            className="touch-target h-6.5 rounded-md text-muted-foreground aria-pressed:bg-muted aria-pressed:text-foreground any-pointer-coarse:w-9"
            onClick={() => onChange(id)}
          >
            <Icon />
          </Button>
        </Tooltip>
      ))}
    </div>
  );
}
