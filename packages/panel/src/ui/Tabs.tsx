import type { ReactNode } from "react";

import { cn } from "./cn.ts";
import { Icon } from "./Icons.tsx";
import { useScrollEdges } from "./scrollEdges.ts";
import { Tabs as Root, TabsList, TabsTrigger } from "./shadcn/tabs.tsx";

export interface TabItem<Id extends string> {
  readonly id: Id;
  readonly label: ReactNode;
}

const scrollIntoReach = (node: HTMLElement | null) =>
  node?.scrollIntoView({ block: "nearest", inline: "center" });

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
  const strip = useScrollEdges("x");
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
        ref={strip.watch}
        onScroll={strip.onScroll}
        className="-mx-4 no-scrollbar overflow-x-auto overflow-y-hidden px-4 rule-below md:mx-0 md:px-0"
      >
        <TabsList variant="line" aria-label={label} activateOnFocus>
          {items.map((item) => (
            <TabsTrigger
              key={item.id}
              value={item.id}
              className="h-full flex-none px-2 group-data-horizontal/tabs:after:-bottom-1"
              ref={item.id === value ? scrollIntoReach : undefined}
            >
              {item.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
      {strip.beyond.start ? (
        <span
          aria-hidden
          className={cn(CUE, "-left-4 justify-start bg-linear-to-r pl-1 md:left-0")}
        >
          <Icon name="chevronLeft" className="size-4" />
        </span>
      ) : null}
      {strip.beyond.end ? (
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
