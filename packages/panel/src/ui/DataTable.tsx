/**
 * Uses overflow-x: clip when the table fits its card so sticky headers stick to the viewport;
 * switches to ScrollArea on horizontal overflow (which disables sticky headers because the
 * viewport becomes the scroll container).
 */
import { useState, type ComponentProps, type ReactNode } from "react";

import { cn } from "./cn.ts";
import { ScrollArea } from "./ScrollArea.tsx";

export type Column =
  | string
  | {
      readonly label: string;
      readonly hidden?: boolean;
      readonly end?: boolean;
      readonly wide?: boolean;
    };

const headOf = (column: Column) => (typeof column === "string" ? { label: column } : column);

function Th({ column }: { readonly column: Column }) {
  const { label, hidden = false, end = false, wide = false } = headOf(column);
  return (
    <th
      scope="col"
      className={cn(
        // Sticky cells leave collapsed borders behind, so draw the bottom rule on the cell itself.
        "sticky top-0 z-10 h-9 bg-card px-3 text-left text-xs font-medium whitespace-nowrap text-muted-foreground after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:border-b after:border-border",
        end && "text-right",
        wide && "max-sm:hidden",
      )}
    >
      <span className={hidden ? "sr-only" : undefined}>{label}</span>
    </th>
  );
}

export function Table({
  columns,
  children,
  className,
}: {
  readonly columns: ReadonlyArray<Column>;
  readonly children: ReactNode;
  readonly className?: string | undefined;
}) {
  const [fits, setFits] = useState(true);
  const measure = (node: HTMLTableElement | null) => {
    const frame = node?.closest<HTMLElement>("[data-table-frame]");
    if (node === null || frame === null || frame === undefined) return;
    const observer = new ResizeObserver(() => setFits(node.offsetWidth <= frame.clientWidth + 1));
    observer.observe(frame);
    observer.observe(node);
    return () => observer.disconnect();
  };
  const table = (
    <table ref={measure} className={cn("w-full border-collapse text-sm", className)}>
      <thead>
        <tr>
          {columns.map((column) => (
            <Th key={headOf(column).label} column={column} />
          ))}
        </tr>
      </thead>
      {/* Isolates a stacking context so elevated row elements stay beneath the sticky header. */}
      <tbody className="isolate">{children}</tbody>
    </table>
  );
  return (
    <div data-table-frame className="w-full min-w-0">
      {fits ? (
        <div className="overflow-x-clip">{table}</div>
      ) : (
        <ScrollArea axis="x" className="w-full">
          {table}
        </ScrollArea>
      )}
    </div>
  );
}

export function Tr({ className, ...props }: ComponentProps<"tr">) {
  return (
    <tr
      className={cn(
        "border-b border-border/60 transition-colors last:border-b-0 hover:bg-accent/40",
        className,
      )}
      {...props}
    />
  );
}

export function Td({ className, ...props }: ComponentProps<"td">) {
  return <td className={cn("h-10 px-3 align-middle wrap-anywhere", className)} {...props} />;
}
