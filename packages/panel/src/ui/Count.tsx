import { cn } from "./cn.ts";
import type { Shown } from "./count.ts";

/** The characters "11 of 11" takes. A count keeps that room, so filtering its list moves nothing. */
export const countRoom = ({ total }: Shown) => 2 * String(total).length + 4;

/** "11", or "3 of 11" while a filter hides some. A narrow group has room for the "3" alone. */
export function CountText({ shown, total }: Shown) {
  if (shown === total) return total;
  return (
    <>
      {shown}
      <span className="@max-sm/group:sr-only"> of {total}</span>
    </>
  );
}

/** A count in words, for a list its page already names: "9 recipes", "2 of 9 recipes". */
export function ListCount({
  one,
  many,
  className,
  ...count
}: Shown & { readonly one: string; readonly many: string; readonly className?: string }) {
  return (
    <p
      role="status"
      style={{ minWidth: `${countRoom(count) + many.length}ch` }}
      className={cn("shrink-0 text-xs text-muted-foreground tabular-nums", className)}
    >
      <CountText {...count} /> {count.total === 1 ? one : many}
    </p>
  );
}
