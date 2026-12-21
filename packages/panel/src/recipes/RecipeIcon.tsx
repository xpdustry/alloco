import type { Schemas } from "../api/client.ts";
import { BrandIcon } from "../ui/BrandIcons.tsx";
import { cn } from "../ui/cn.ts";
import { profileOf } from "./catalogue.ts";
import { artOf, toneOf, type RecipeArt } from "./icons.ts";

/** A recipe's mark on its tile, `size-9` unless `className` says otherwise. */
export function RecipeArtTile({
  art,
  className,
}: {
  readonly art: RecipeArt;
  readonly className?: string | undefined;
}) {
  const { mark } = art;
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex size-9 shrink-0 items-center justify-center rounded-lg [&_img]:size-6 [&_svg]:size-4.5",
        toneOf(art),
        className,
      )}
    >
      {"glyph" in mark ? (
        <mark.glyph />
      ) : "brand" in mark ? (
        <BrandIcon brand={mark.brand} />
      ) : (
        // Detailed logos in their own colours: they need more of the tile than a flat mark.
        <img src={mark.image} alt="" className="object-contain" />
      )}
    </span>
  );
}

export function RecipeIcon({
  recipe,
  large = false,
}: {
  readonly recipe: Schemas["Recipe"];
  readonly large?: boolean;
}) {
  return (
    <RecipeArtTile
      art={artOf(profileOf(recipe.latestRevision).icon, recipe)}
      className={large ? "size-10 [&_img]:size-7 [&_svg]:size-5" : undefined}
    />
  );
}
