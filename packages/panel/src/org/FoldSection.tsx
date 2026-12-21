import { type ReactNode, useRef } from "react";

import { cn } from "../ui/cn.ts";
import { countOf } from "../ui/count.ts";
import { CountText } from "../ui/Count.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { FoldGlyph } from "../ui/FoldGlyph.tsx";

/** What a card's sections are headed by: a band that stays in reach while their rows scroll by. */
const BAND = "sticky top-screen z-10 bg-card text-sm font-normal";
const ROW =
  "flex min-h-10 w-full items-center gap-2 bg-muted/40 px-4 py-2 text-left pointer-coarse:min-h-11";

const headcount = (count: number) => `${count} ${count === 1 ? "person" : "people"}`;

function Label({ children, beside }: { readonly children: string; readonly beside?: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
      <span className="font-semibold wrap-anywhere">{children}</span>
      {beside}
    </span>
  );
}

function Count({ kept, total }: { readonly kept: number; readonly total: number }) {
  return (
    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
      <CountText {...countOf(kept, total)} />
    </span>
  );
}

/** A section that does not fold, with a line on what it holds. */
export function SectionBand({
  id,
  label,
  kept,
  total,
  amongFolds = false,
  children,
}: {
  readonly id?: string;
  readonly label: string;
  /** How many of `total` a filter keeps: all of them at rest. Left out, nothing is counted. */
  readonly kept?: number;
  readonly total?: number;
  /** Its count stands over those of sections that fold, whose arrows end the band. */
  readonly amongFolds?: boolean;
  readonly children?: ReactNode;
}) {
  return (
    <>
      <h3 data-row={id} className={BAND}>
        <span className={ROW}>
          <Label>{label}</Label>
          {kept === undefined || total === undefined ? null : <Count kept={kept} total={total} />}
          {amongFolds ? <span aria-hidden className="w-4 shrink-0" /> : null}
        </span>
      </h3>
      {children === undefined ? null : (
        <p className="border-t border-border/60 px-4 py-2.5 text-xs text-pretty text-muted-foreground">
          {children}
        </p>
      )}
    </>
  );
}

/** A section of people under a band that counts them, and folds them from anywhere. */
export function FoldSection({
  id,
  label,
  kept,
  total,
  open,
  onFold,
  beside,
  children,
}: {
  /** Names the heading's row among the list's, for whoever moves focus between them. */
  readonly id: string;
  readonly label: string;
  /** How many of `total` a filter keeps: all of them at rest. */
  readonly kept: number;
  readonly total: number;
  readonly open: boolean;
  readonly onFold: () => void;
  /** Said after the label, in the heading. */
  readonly beside?: ReactNode;
  readonly children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    <Disclosure.Root
      open={open}
      onOpenChange={() => {
        onFold();
        // Shut from a heading stuck at the top of a long list, it comes back to where it now lies.
        if (open) {
          requestAnimationFrame(() => heading.current?.scrollIntoView({ block: "nearest" }));
        }
      }}
      className="not-first:border-t"
    >
      <h3 ref={heading} className={cn(BAND, "scroll-mt-screen")}>
        <Disclosure.Trigger
          data-row={id}
          aria-label={`${label}, ${headcount(kept)}`}
          className={cn(ROW, "group focus-ring-inset transition-colors hover:bg-muted/70")}
        >
          <Label beside={beside}>{label}</Label>
          <Count kept={kept} total={total} />
          <FoldGlyph />
        </Disclosure.Trigger>
      </h3>
      <Disclosure.Panel className="border-t border-border/60">{children}</Disclosure.Panel>
    </Disclosure.Root>
  );
}
