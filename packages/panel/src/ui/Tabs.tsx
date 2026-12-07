import { useState, type ReactNode } from "react";

import { cn } from "./cn.ts";
import { Icon } from "./Icons.tsx";
import { Tabs as Root, TabsList, TabsTrigger } from "./shadcn/tabs.tsx";

export interface TabItem<Id extends string> {
  readonly id: Id;
  readonly label: ReactNode;
}

interface More {
  readonly left: boolean;
  readonly right: boolean;
}

const scrollIntoReach = (node: HTMLElement | null) =>
  node?.scrollIntoView({ block: "nearest", inline: "center" });

/** 1 px tolerance for subpixel layout widths falling short of scrollWidth. */
const moreOf = (strip: HTMLElement): More => ({
  left: strip.scrollLeft > 1,
  right: strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1,
});

const CUE =
  "pointer-events-none absolute inset-y-0 z-10 flex w-12 items-center from-background from-55% to-transparent text-muted-foreground";

export function Tabs<Id extends string>({
  items,
  value,
  onChange,
  label,
}: {
  readonly items: ReadonlyArray<TabItem<Id>>;
  readonly value: Id;
  readonly onChange: (id: Id) => void;
  readonly label: string;
}) {
  const [more, setMore] = useState<More>({ left: false, right: false });
  const read = (strip: HTMLElement) => {
    const next = moreOf(strip);
    setMore((old) => (old.left === next.left && old.right === next.right ? old : next));
  };
  const watch = (strip: HTMLDivElement | null) => {
    if (strip === null) return;
    const observer = new ResizeObserver(() => read(strip));
    observer.observe(strip);
    if (strip.firstElementChild !== null) observer.observe(strip.firstElementChild);
    return () => observer.disconnect();
  };
  return (
    <Root
      value={value}
      className="relative"
      onValueChange={(next) => {
        const item = items.find((each) => each.id === next);
        if (item !== undefined) onChange(item.id);
      }}
    >
      <div
        ref={watch}
        onScroll={(event) => read(event.currentTarget)}
        className="-mx-4 no-scrollbar overflow-x-auto border-b px-4 md:mx-0 md:px-0"
      >
        <TabsList variant="line" aria-label={label} activateOnFocus className="-mb-px">
          {items.map((item) => (
            <TabsTrigger
              key={item.id}
              value={item.id}
              className="flex-none px-2"
              ref={item.id === value ? scrollIntoReach : undefined}
            >
              {item.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
      {more.left ? (
        <span
          aria-hidden
          className={cn(CUE, "-left-4 justify-start bg-linear-to-r pl-1 md:left-0")}
        >
          <Icon name="chevronLeft" className="size-4" />
        </span>
      ) : null}
      {more.right ? (
        <span
          aria-hidden
          className={cn(CUE, "-right-4 justify-end bg-linear-to-l pr-1 md:right-0")}
        >
          <Icon name="chevronRight" className="size-4" />
        </span>
      ) : null}
    </Root>
  );
}
