import { Check, Palette } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../ui/shadcn/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { palettes, savePalette, usePalette } from "../ui/theme.ts";

export function ThemeMenu({ children }: { readonly children?: ReactNode }) {
  const selected = usePalette();
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Theme"
                  className="touch-target phone:w-full! phone:justify-between phone:pr-3 phone:pl-1 desk:pointer-coarse:mx-2"
                />
              }
            />
          }
        >
          {children}
          <Palette />
        </TooltipTrigger>
        <TooltipContent>Theme</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="desk:w-48">
        {palettes.map(({ value, label }) => (
          <DropdownMenuItem
            key={value}
            role="menuitemradio"
            aria-checked={selected === value}
            className="min-h-8 gap-2 px-2"
            onClick={() => savePalette(value)}
          >
            <span
              aria-hidden
              data-imprime={value}
              className="size-4 shrink-0 rounded-full bg-linear-to-br from-card from-50% to-brand to-50% ring-1 ring-foreground/15"
            />
            {label}
            {selected === value ? <Check className="ml-auto" /> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
