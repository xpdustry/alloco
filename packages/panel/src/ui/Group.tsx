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
import { CountText, countRoom, ListCount } from "./Count.tsx";
import { Icon, type IconName } from "./Icons.tsx";
import { Badge } from "./reui/badge.tsx";
import { Tile } from "./Tile.tsx";

/**
 * A title comes with its icon. Without one, `label` names the list for a screen reader. A page that is
 * one list says what it `counts` opposite the actions, and has its search in a line of its own.
 */
type Named =
  | {
      readonly title: ReactNode;
      readonly icon: IconName;
      readonly count?: Count;
      readonly label?: never;
      readonly counts?: never;
    }
  | {
      readonly title?: never;
      readonly icon?: never;
      readonly count?: Count;
      readonly label?: string;
      readonly counts?: never;
    }
  | {
      readonly title?: never;
      readonly icon?: never;
      readonly label: string;
      readonly counts: { readonly one: string; readonly many: string };
      /** `undefined` while it loads: its line keeps its height. */
      readonly count: Shown | undefined;
    };

type HeadProps = Named & {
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

const given = (part: unknown) => part !== undefined && part !== null && part !== false;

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
      <span className="@max-md/group:sr-only"> {rest}</span>
    </span>
  );
}

/** A group's title and the line about it, or either alone. */
function GroupName({
  heading,
  title,
  count,
  description,
}: {
  readonly heading: Pick<ComponentProps<"h2">, "id" | "ref" | "tabIndex"> | undefined;
  readonly title: ReactNode;
  readonly count: Count;
  readonly description: ReactNode;
}) {
  return (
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
  );
}

/** Where a head's search and filters go: beside a title that has room, under a count, or first. */
const TOOLS = {
  beside:
    "order-last basis-full @3xl/group:order-none @3xl/group:basis-auto @3xl/group:*:data-quick-filter:w-60 @3xl/group:*:data-quick-filter:flex-none",
  under: "order-last basis-full",
  alone: "mr-auto flex-1 has-data-quick-filter:basis-56 *:data-quick-filter:max-w-sm",
} as const;

function GroupTools({
  place,
  children,
}: {
  readonly place: keyof typeof TOOLS;
  readonly children: ReactNode;
}) {
  return (
    <div
      data-slot="group-toolbar"
      className={cn(
        "flex min-w-0 items-center gap-2 *:data-quick-filter:min-w-0 *:data-quick-filter:flex-1",
        TOOLS[place],
      )}
    >
      {children}
    </div>
  );
}

/** What stands above a card, or above a grid of them. Its edges are theirs, so nothing in it is padded. */
export function GroupHead({
  heading,
  icon,
  title,
  count,
  counts,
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
      {counts === undefined ? null : (
        <div className="mr-auto flex min-h-8 items-center pointer-coarse:min-h-9">
          {typeof count === "object" ? <ListCount {...count} {...counts} /> : null}
        </div>
      )}
      {named ? (
        <GroupName heading={heading} title={title} count={count} description={description} />
      ) : null}
      {given(toolbar) ? (
        <GroupTools place={counts === undefined ? (named ? "beside" : "alone") : "under"}>
          {toolbar}
        </GroupTools>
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
  const headed = [head.title, head.counts, head.description, head.toolbar, head.actions].some(
    given,
  );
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
