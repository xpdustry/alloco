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
  return <Primitive className={cn("gap-0 overflow-clip py-0", className)} {...props} />;
}

export function CardHeader({
  title,
  count,
  description,
  actions,
  stack = false,
  className,
}: {
  readonly title: ReactNode;
  readonly count?: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  readonly stack?: boolean;
  readonly className?: string | undefined;
}) {
  const described = description !== undefined && description !== null && description !== "";
  return (
    <PrimitiveHeader
      className={cn(
        "min-h-14 content-center border-b py-3 [.border-b]:pb-3",
        !described && "items-center",
        className,
      )}
    >
      <CardTitle className={cn("text-sm", stack && "max-sm:col-span-2")}>
        <h2 className="flex items-center gap-2">
          {title}
          {count === undefined ? null : (
            <Badge variant="secondary" size="sm" className="tabular-nums">
              {count}
            </Badge>
          )}
        </h2>
      </CardTitle>
      {described ? (
        <CardDescription className={cn("text-xs", stack && "max-sm:col-span-2")}>
          {description}
        </CardDescription>
      ) : null}
      {actions === undefined ? null : (
        <CardAction
          className={cn(
            "flex flex-wrap items-center gap-2 self-center",
            !described && "row-span-1",
            stack &&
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
}: {
  readonly label: ReactNode;
  readonly children: ReactNode;
  readonly mono?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn("mt-0.5 truncate text-sm tabular-nums", mono && "font-mono text-xs")}>
        {children}
      </dd>
    </div>
  );
}
