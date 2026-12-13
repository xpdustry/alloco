import { Check, ChevronRight, type LucideIcon } from "lucide-react";

import { cn } from "../ui/cn.ts";
import { navigate, useSearchParam } from "./router.ts";

export const useSectionNavigation = <Id extends string>(
  tab: Id,
  mobile: boolean,
  path: (id: Id) => string,
) => {
  const moreOpen = useSearchParam("more") !== null && mobile;
  const openMore = () => navigate(path(tab) + "?more");
  const select = (next: Id | "more") => {
    if (next === "more") openMore();
    else if (moreOpen || next !== tab) navigate(path(next));
  };
  return { moreOpen, openMore, select };
};

interface Sections<Id extends string> {
  readonly label: string;
  readonly items: ReadonlyArray<{ readonly id: Id; readonly label: string }>;
  readonly value: string;
  readonly onChange: (id: Id) => void;
}

export function MobileSections<Id extends string>({ label, items, value, onChange }: Sections<Id>) {
  return (
    <nav aria-label={label} className="flex gap-1 border-b border-border px-2.5">
      {items.map((item) => {
        const active = value === item.id;
        return (
          <button
            key={item.id}
            type="button"
            aria-current={active ? "page" : undefined}
            onClick={() => onChange(item.id)}
            className={cn(
              "relative flex min-h-11 min-w-0 flex-1 items-center justify-center px-1 text-xs font-medium whitespace-nowrap focus-ring-inset transition-colors @[340px]/header:text-sm",
              active
                ? "text-foreground after:absolute after:inset-x-1.5 after:-bottom-px after:h-0.5 after:bg-brand"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <span className="truncate">{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
}

export function MobileSectionList<Id extends string>({
  label,
  items,
  value,
  onChange,
}: Omit<Sections<Id>, "items"> & {
  readonly items: ReadonlyArray<{
    readonly id: Id;
    readonly label: string;
    readonly icon: LucideIcon;
  }>;
}) {
  return (
    <ul aria-label={label} className="divide-y divide-border/60 border-b">
      {items.map((item) => {
        const Glyph = item.icon;
        const active = value === item.id;
        return (
          <li key={item.id}>
            <button
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => onChange(item.id)}
              className="flex min-h-13 w-full items-center gap-3 px-4 py-3 text-left text-sm font-medium text-foreground focus-ring-inset active:bg-accent"
            >
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted/60 text-muted-foreground">
                <Glyph className="size-4.5" aria-hidden />
              </span>
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {active ? (
                <Check className="size-4 shrink-0 text-brand" aria-hidden />
              ) : (
                <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function MobileSectionBar({
  label,
  onAllSections,
}: {
  readonly label: string;
  readonly onAllSections: () => void;
}) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-2 border-b border-border px-4 py-1.5">
      <h2 className="truncate text-sm font-semibold text-foreground">{label}</h2>
      <button
        type="button"
        onClick={onAllSections}
        className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-md px-1 text-xs font-medium text-muted-foreground focus-ring hover:text-foreground"
      >
        All sections
        <ChevronRight className="size-3.5" aria-hidden />
      </button>
    </div>
  );
}
