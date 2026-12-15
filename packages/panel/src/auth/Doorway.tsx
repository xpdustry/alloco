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
    <ScrollArea className="h-dvh">
      <main className="grid min-h-dvh place-items-center sm:px-4 sm:py-8">
        <div
          className={cn(
            "w-full min-w-0 overflow-clip text-sm max-sm:self-start sm:rounded-xl sm:bg-card sm:ring-1 sm:ring-foreground/10",
            wide ? "sm:max-w-lg" : "sm:max-w-sm",
          )}
        >
          <Imprime>
            <header className="flex min-h-26 flex-col justify-center gap-2 border-b px-5 pt-4 pb-3 sm:px-6">
              <AllocoLogo open />
              <ScreenHeading standalone className="text-xl">
                {title}
              </ScreenHeading>
            </header>
          </Imprime>
          <div className="p-5 sm:p-6 pointer-coarse:[&_[data-slot=input-group]]:h-11 pointer-coarse:[&_[data-slot=input-group]_button]:size-10 pointer-coarse:[&_[data-slot=input]]:h-11 pointer-coarse:[&_button[type=submit]]:h-11">
            {children}
          </div>
        </div>
      </main>
    </ScrollArea>
  );
}
