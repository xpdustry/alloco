import type { ReactNode } from "react";

import { Card, CardHeader } from "./Card.tsx";
import { cn } from "./cn.ts";

/**
 * A card of related FieldRows under one title, a hairline between each row. Leave out the title for
 * a lone row, like a danger zone.
 */
export function SettingsGroup({
  title,
  count,
  description,
  actions,
  stack,
  tone,
  className,
  children,
}: {
  readonly title?: ReactNode;
  readonly count?: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  readonly stack?: boolean;
  /** Rings a group whose rows cannot be undone. */
  readonly tone?: "danger";
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <Card
      data-tone={tone}
      className={cn(
        tone === "danger" && [
          "ring-destructive-border",
          // A phone's full-width sections drop the ring, so frame the group and tint it instead.
          "phone:in-[[data-panel-page]]:border-y phone:in-[[data-panel-page]]:border-destructive-border phone:in-[[data-panel-page]]:bg-destructive-surface",
        ],
        className,
      )}
    >
      {title === undefined ? null : (
        <CardHeader
          title={title}
          count={count}
          description={description}
          actions={actions}
          {...(stack === undefined ? {} : { stack })}
        />
      )}
      <div className="flex flex-col">{children}</div>
    </Card>
  );
}
