import type { ReactNode } from "react";

import { AllocoLogo } from "../ui/AllocoLogo.tsx";
import { cn } from "../ui/cn.ts";
import { Imprime } from "../ui/Imprime.tsx";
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
    <ScrollArea className="visible-frame inset-x-0 px-safe">
      <main className="grid min-h-full place-items-center desk:px-4 desk:py-8">
        <div
          className={cn(
            "w-full min-w-0 overflow-clip text-sm phone:self-start desk:rounded-xl desk:bg-card desk:ring-1 desk:ring-foreground/10",
            wide ? "desk:max-w-lg" : "desk:max-w-sm",
          )}
        >
          <Imprime>
            <header className="flex min-h-26 flex-col justify-center gap-2 border-b px-5 pt-4 pb-3 phone:pt-safe-3 desk:px-6 [@media(height<31.25rem)]:min-h-0">
              <AllocoLogo open />
              <ScreenHeading standalone className="text-xl">
                {title}
              </ScreenHeading>
            </header>
          </Imprime>
          <div className="p-5 desk:p-6">{children}</div>
        </div>
      </main>
    </ScrollArea>
  );
}
