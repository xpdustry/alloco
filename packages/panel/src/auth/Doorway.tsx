import type { ReactNode } from "react";

import { AllocoLogo } from "../ui/AllocoLogo.tsx";
import { Card } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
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
        <Card
          className={cn(
            "relative w-full p-6 before:absolute before:inset-x-0 before:top-0 before:h-px before:bg-linear-to-r before:from-transparent before:via-brand/70 before:to-transparent",
            wide ? "max-w-lg" : "max-w-sm",
          )}
        >
          <div className="mb-4">
            <AllocoLogo open />
            <ScreenHeading standalone className="mt-4 text-lg">
              {title}
            </ScreenHeading>
          </div>
          {children}
        </Card>
      </main>
    </ScrollArea>
  );
}
