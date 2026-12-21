import { Check, ChevronRight, type LucideIcon } from "lucide-react";
import { useDeferredValue, useEffect } from "react";

import { navigate, replaceView, useSearchParam } from "./router.ts";
import { useShell } from "./shell.ts";

export const useSectionNavigation = <Id extends string>(
  tab: Id,
  mobile: boolean,
  path: (id: Id) => string,
) => {
  // Defer with the path in Shell so closing More never remounts the outgoing tab.
  const more = useSearchParam("more") !== null;
  const moreOpen = useDeferredValue(more) && mobile;
  const desktop = useShell() === "desktop";
  const stale = more && desktop;
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- a desktop shows the section itself: drops More from the address, or the next change to a phone would unmount that section and its draft.
  useEffect(() => {
    if (stale) replaceView("more", null);
  }, [stale]);
  // Sections are one place in history: Back leaves the screen, not the last section.
  const openMore = () => navigate(path(tab) + "?more", { replace: true });
  const select = (next: Id | "more") => {
    if (next === "more") openMore();
    else if (moreOpen || next !== tab) navigate(path(next), { replace: true });
  };
  return { moreOpen, select };
};

export function MobileSectionList<Id extends string>({
  label,
  items,
  value,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (id: Id) => void;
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
