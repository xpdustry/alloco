import {
  useId,
  type ComponentProps,
  type CSSProperties,
  type KeyboardEventHandler,
  type ReactNode,
} from "react";

import { Card } from "./Card.tsx";
import { cn } from "./cn.ts";
import type { Shown } from "./count.ts";
import { CountText, countRoom } from "./Count.tsx";
import { Icon, type IconName } from "./Icons.tsx";
import { Badge } from "./reui/badge.tsx";
import { Tile } from "./Tile.tsx";

/** A title comes with its icon. Without one, `label` names the list for a screen reader. */
type Named =
  | { readonly title: ReactNode; readonly icon: IconName; readonly label?: never }
  | { readonly title?: never; readonly icon?: never; readonly label?: string };

type HeadProps = Named & {
  readonly count?: Count;
  readonly description?: ReactNode;
  /** Search and filters: beside the actions where there is room, in a row of their own where there is not. */
  readonly toolbar?: ReactNode;
  readonly actions?: ReactNode;
};

/** A list a filter can shorten gives both numbers: see `countOf`. */
type Count = number | string | Shown | undefined;

const roomOf = (count: Shown): CSSProperties & Readonly<Record<"--count-room", string>> => ({
  "--count-room": `calc(${countRoom(count)}ch + 0.5rem)`,
});

const given = (part: ReactNode) => part !== undefined && part !== null && part !== false;

/** A group's name and count. */
function GroupTitle({
  title,
  count,
  className,
  ...heading
}: Omit<ComponentProps<"h2">, "title"> & {
  readonly title: ReactNode;
  readonly count?: Count;
}) {
  return (
    <h2
      className={cn(
        "flex min-w-0 items-center gap-2 text-base leading-6 font-heading font-semibold wrap-anywhere outline-none",
        className,
      )}
      {...heading}
    >
      {title}
      {count === undefined ? null : (
        <span
          className="flex text-xs @sm/group:min-w-(--count-room)"
          style={typeof count === "object" ? roomOf(count) : undefined}
        >
          <Badge variant="secondary" size="sm" className="tabular-nums" aria-live="polite">
            {typeof count === "object" ? <CountText {...count} /> : count}
          </Badge>
        </span>
      )}
    </h2>
  );
}

/** A button's words above a group: a phone draws the first and says them all, so it keeps its line. */
export function Words({ rest, children }: { readonly rest: string; readonly children: string }) {
  return (
    <span>
      {children}
      <span className="@max-sm/group:sr-only"> {rest}</span>
    </span>
  );
}

/** What stands above a card, or above a grid of them. Its edges are theirs, so nothing in it is padded. */
export function GroupHead({
  heading,
  icon,
  title,
  count,
  description,
  toolbar,
  actions,
}: HeadProps & {
  readonly heading?: Pick<ComponentProps<"h2">, "id" | "ref" | "tabIndex">;
}) {
  const named = given(title) || given(description);
  return (
    <div data-slot="group-head" className="flex min-w-0 flex-wrap items-center gap-2">
      {icon === undefined ? null : (
        <Tile className={cn("mr-1", given(description) && "mt-1 self-start")}>
          <Icon name={icon} />
        </Tile>
      )}
      {named ? (
        <div
          className={cn(
            "mr-auto flex min-w-0 flex-1 flex-col gap-0.5",
            // A title alone stays whole, and the actions take the next line when they must.
            given(description) ? "basis-28 pr-2" : "basis-auto",
          )}
        >
          {given(title) ? <GroupTitle {...heading} title={title} count={count} /> : null}
          {given(description) ? (
            <div className="text-xs text-pretty text-muted-foreground">{description}</div>
          ) : null}
        </div>
      ) : null}
      {given(toolbar) ? (
        <div
          data-slot="group-toolbar"
          className={cn(
            "flex min-w-0 items-center gap-2 *:data-quick-filter:min-w-0 *:data-quick-filter:flex-1",
            named
              ? "order-last basis-full @3xl/group:order-none @3xl/group:basis-auto @3xl/group:*:data-quick-filter:w-60 @3xl/group:*:data-quick-filter:flex-none"
              : "mr-auto flex-1 has-data-quick-filter:basis-56 *:data-quick-filter:max-w-sm",
          )}
        >
          {toolbar}
        </div>
      ) : null}
      {given(actions) ? (
        <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">{actions}</div>
      ) : null}
    </div>
  );
}

/**
 * One subject on a page: what it is above, then a card that holds nothing but its rows. Leave the
 * title out when the page is named after its only group.
 */
export function Group({
  tone,
  className,
  onKeyDown,
  children,
  ...head
}: HeadProps & {
  /** Rings a group whose rows cannot be undone. */
  readonly tone?: "danger";
  /** For the card. */
  readonly className?: string | undefined;
  readonly onKeyDown?: KeyboardEventHandler<HTMLElement>;
  readonly children: ReactNode;
}) {
  const id = useId();
  const headed = [head.title, head.description, head.toolbar, head.actions].some(given);
  return (
    <section
      data-slot="group"
      onKeyDown={onKeyDown}
      aria-labelledby={given(head.title) ? id : undefined}
      aria-label={head.label}
      className="@container/group flex min-w-0 flex-col gap-3"
    >
      {headed ? <GroupHead heading={{ id }} {...head} /> : null}
      <Card
        data-tone={tone}
        className={cn(tone === "danger" && "ring-destructive-border", className)}
      >
        {children}
      </Card>
    </section>
  );
}
