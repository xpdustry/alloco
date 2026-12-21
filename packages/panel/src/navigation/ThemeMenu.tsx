import { Check, Palette } from "lucide-react";

import { Button } from "../ui/shadcn/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { palettes, savePalette, usePalette, type Palette as Theme } from "../ui/theme.ts";

/** A theme's surface and accent, at a glance. */
export function ThemeSwatch({ palette }: { readonly palette: Theme }) {
  return (
    <span
      aria-hidden
      data-imprime={palette}
      className="size-4 shrink-0 rounded-full bg-linear-to-br from-card from-50% to-brand to-50% ring-1 ring-foreground/15"
    />
  );
}

/** Every theme, with the one in use checked. */
export function ThemeChoices() {
  const selected = usePalette();
  return palettes.map(({ value, label }) => (
    <DropdownMenuItem
      key={value}
      role="menuitemradio"
      aria-checked={selected === value}
      className="min-h-8 gap-2 px-2"
      onClick={() => savePalette(value)}
    >
      <ThemeSwatch palette={value} />
      {label}
      {selected === value ? <Check className="ml-auto" /> : null}
    </DropdownMenuItem>
  ));
}

export function ThemeMenu() {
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
                  className="touch-target pointer-coarse:mx-2"
                />
              }
            />
          }
        >
          <Palette />
        </TooltipTrigger>
        <TooltipContent>Theme</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-48">
        <ThemeChoices />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
