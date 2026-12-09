import { Folder } from "lucide-react";

import { cn } from "../ui/cn.ts";
import { colourOf, GLYPH_BY_ID, type Look } from "./look.ts";

/** A project's glyph on its tinted square, as Home tiles and the icon picker show it. */
export function ProjectIcon({
  look,
  className,
}: {
  readonly look: Look;
  readonly className?: string;
}) {
  const Glyph = GLYPH_BY_ID[look.icon] ?? Folder;
  const colour = colourOf(look);
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-md [&_svg]:size-4",
        colour?.bg,
        colour?.fg ?? "text-muted-foreground",
        className,
      )}
    >
      <Glyph />
    </span>
  );
}

/** A project's bare glyph in its colour, for the sidebar's rows. */
export function ProjectGlyph({ look }: { readonly look: Look }) {
  const Glyph = GLYPH_BY_ID[look.icon] ?? Folder;
  return <Glyph className={colourOf(look)?.fg ?? undefined} />;
}
