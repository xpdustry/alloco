import type { ComponentProps, ReactNode } from "react";

import { cn } from "./cn.ts";
import { Badge } from "./reui/badge.tsx";
import {
  Card as Primitive,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader as PrimitiveHeader,
  CardTitle,
} from "./shadcn/card.tsx";

export function Card({ className, ...props }: ComponentProps<typeof Primitive>) {
  return (
    <Primitive
      className={cn(
        "gap-0 overflow-clip py-0",
        "max-md:in-[[data-panel-page]]:mobile-section",
        className,
      )}
      {...props}
    />
  );
}

/** A card's header when it holds a toolbar rather than CardHeader's title and actions. */
export function HeaderBar({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="header-bar"
      className={cn(
        "flex header-bar shrink-0 items-center gap-2 border-b px-3 max-md:px-4 md:any-pointer-coarse:gap-y-3",
        className,
      )}
      {...props}
    />
  );
}

export function CardHeader({
  title,
  count,
  description,
  actions,
  stack,
  className,
}: {
  readonly title: ReactNode;
  readonly count?: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  /** Stacks the actions under the title on a phone; on by default when there are both a description and actions. */
  readonly stack?: boolean;
  readonly className?: string | undefined;
}) {
  const described =
    description !== undefined &&
    description !== null &&
    description !== false &&
    description !== "";
  const stacked = stack ?? (described && actions !== undefined);
  return (
    <PrimitiveHeader
      className={cn(
        "content-center border-b",
        described ? "min-h-14 py-3" : "header-bar items-center",
        stacked && !described && "max-sm:py-3",
        className,
      )}
    >
      <CardTitle className={cn("text-sm", stacked && "max-sm:col-span-2")}>
        <h2 className="flex min-w-0 items-center gap-2 wrap-anywhere">
          {title}
          {count === undefined ? null : (
            <Badge variant="secondary" size="sm" className="tabular-nums">
              {count}
            </Badge>
          )}
        </h2>
      </CardTitle>
      {described ? (
        <CardDescription className={cn("text-xs", stacked && "max-sm:col-span-2")}>
          {description}
        </CardDescription>
      ) : null}
      {actions === undefined ? null : (
        <CardAction
          className={cn(
            "flex flex-wrap items-center gap-2 self-center",
            !described && "row-span-1",
            stacked &&
              "max-sm:col-span-2 max-sm:col-start-1 max-sm:row-span-1 max-sm:row-start-auto max-sm:mt-1 max-sm:justify-self-stretch",
          )}
        >
          {actions}
        </CardAction>
      )}
    </PrimitiveHeader>
  );
}

export function CardBody({ className, ...props }: ComponentProps<"div">) {
  return <CardContent className={cn("py-4", className)} {...props} />;
}

export function Detail({
  label,
  children,
  mono = false,
  truncate = false,
}: {
  readonly label: ReactNode;
  readonly children: ReactNode;
  readonly mono?: boolean;
  /** One line with an ellipsis; values wrap by default, so images, digests and paths stay whole. */
  readonly truncate?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          "mt-0.5 text-sm tabular-nums",
          truncate ? "truncate" : "wrap-anywhere",
          mono && "font-mono text-xs",
        )}
      >
        {children}
      </dd>
    </div>
  );
}
