import type { ReactNode } from "react";

import { Card } from "../ui/Card.tsx";
import { ScreenHeading } from "../ui/Page.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";

export function Doorway({
  title,
  children,
  wide = false,
}: {
  readonly title: string;
  readonly children: ReactNode;
  readonly wide?: boolean;
}) {
  return (
    <ScrollArea className="h-dvh">
      <main className="grid min-h-dvh place-items-center px-4 py-10">
        <Card className={wide ? "w-full max-w-lg p-6" : "w-full max-w-sm p-6"}>
          <div className="mb-4">
            <p className="font-mono text-sm text-muted-foreground">alloco</p>
            <ScreenHeading className="mt-1 text-lg font-semibold">{title}</ScreenHeading>
          </div>
          {children}
        </Card>
      </main>
    </ScrollArea>
  );
}
