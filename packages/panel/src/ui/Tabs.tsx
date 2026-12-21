import type { ReactNode } from "react";

import { cn } from "./cn.ts";
import { Icon } from "./Icons.tsx";
import { useScrollEdges } from "./scrollEdges.ts";
import { Tabs as Root, TabsList, TabsTrigger } from "./shadcn/tabs.tsx";

export interface TabItem<Id extends string> {
  readonly id: Id;
  readonly label: ReactNode;
}

const scrollIntoReach = (node: HTMLElement | null) => {
  const strip = node?.closest<HTMLElement>('[data-slot="tabs-strip"]');
  if (
    node !== null &&
    strip !== null &&
    strip !== undefined &&
    strip.scrollWidth > strip.clientWidth + 1
  ) {
    node.scrollIntoView({ block: "nearest", inline: "center" });
  }
};

const CUE =
  "pointer-events-none absolute top-0 bottom-px z-10 flex w-10 items-center from-background from-60% to-transparent text-muted-foreground";

interface TabsProps<Id extends string> {
  readonly items: ReadonlyArray<TabItem<Id>>;
  readonly value: Id;
  readonly onChange: (id: Id) => void;
  readonly label: string;
}

export function Tabs<Id extends string>({ items, value, onChange, label }: TabsProps<Id>) {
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
        data-slot="tabs-strip"
        onScroll={strip.onScroll}
        className="no-scrollbar overflow-x-auto overflow-y-hidden rule-below"
      >
        <TabsList
          variant="line"
          aria-label={label}
          activateOnFocus
          // Line tabs paint only their label and rule, so touchscreens make the whole strip tappable.
          className="pointer-coarse:h-11! pointer-coarse:py-0"
        >
          {items.map((item) => (
            <TabsTrigger
              key={item.id}
              value={item.id}
              className="h-full flex-none px-2 group-data-horizontal/tabs:after:-bottom-1 pointer-coarse:group-data-horizontal/tabs:after:bottom-0"
              ref={item.id === value ? scrollIntoReach : undefined}
            >
              {item.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
      {strip.beyond.start ? (
        <span aria-hidden className={cn(CUE, "left-0 justify-start bg-linear-to-r")}>
          <Icon name="chevronLeft" className="size-4" />
        </span>
      ) : null}
      {strip.beyond.end ? (
        <span aria-hidden className={cn(CUE, "right-0 justify-end bg-linear-to-l")}>
          <Icon name="chevronRight" className="size-4" />
        </span>
      ) : null}
    </Root>
  );
}

/**
 * A page's sections. Every section starts at the same place under them, so leave its spacing to
 * this rather than pulling one up. A control in `aside` never makes the row taller.
 */
export function PageTabs<Id extends string>({
  aside,
  ...tabs
}: TabsProps<Id> & { readonly aside?: ReactNode }) {
  return (
    <div data-slot="page-tabs" className="@container page-tabs flex shrink-0 items-center gap-2">
      <div className="min-w-0 flex-1">
        <Tabs {...tabs} />
      </div>
      {aside}
    </div>
  );
}
