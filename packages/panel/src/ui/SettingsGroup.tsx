import type { ReactNode } from "react";

import { Card, CardHeader } from "./Card.tsx";
import { cn } from "./cn.ts";

/**
 * A card of related FieldRows under one title, a hairline between each row. Leave out the title for
 * a lone row, like a danger zone.
 */
export function SettingsGroup({
  title,
  description,
  actions,
  tone,
  className,
  children,
}: {
  readonly title?: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  /** Rings a group whose rows cannot be undone. */
  readonly tone?: "danger";
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <Card
      className={cn(
        tone === "danger" && [
          "ring-destructive-border",
          // A phone's full-width sections drop the ring, so frame the group and tint it instead.
          "max-md:in-[[data-panel-page]]:border-y max-md:in-[[data-panel-page]]:border-destructive-border max-md:in-[[data-panel-page]]:bg-destructive-surface",
        ],
        className,
      )}
    >
      {title === undefined ? null : (
        <CardHeader title={title} description={description} actions={actions} />
      )}
      <div className="flex flex-col">{children}</div>
    </Card>
  );
}
