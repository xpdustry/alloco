import type { Schemas } from "../api/client.ts";
import { BrandIcon } from "../ui/BrandIcons.tsx";
import { cn } from "../ui/cn.ts";
import { profileOf } from "./catalogue.ts";
import { artOf, toneOf, type Fit, type RecipeArt } from "./icons.ts";

/** A recipe's mark on its tile, `size-9` unless `className` says otherwise. */
export function RecipeArtTile({
  art,
  className,
}: {
  readonly art: RecipeArt;
  readonly className?: string | undefined;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex size-9 shrink-0 items-center justify-center rounded-lg [&_svg]:size-4.5 [&_svg[data-brand]]:size-3/5",
        toneOf(art),
        className,
      )}
    >
      <RecipeMark mark={art.mark} />
    </span>
  );
}

/** Shares of the tile, so a tile of any size seats its picture the same way. */
const FIT: Readonly<Record<Fit, string>> = {
  // A faint rim parts the icon's own dark frame from the card around it.
  tile: "size-full rounded-[inherit] object-contain outline-1 -outline-offset-1 outline-white/8",
  tall: "size-[86%] object-contain",
  wide: "size-[82%] object-contain",
  // A round logo looks bigger than a square one of the same width.
  round: "size-[76%] object-contain",
};

/**
 * Just the mark, for a tile drawn elsewhere: an `svg` the tile sizes (`[data-brand]` for a
 * logo), or an `img` that sizes itself.
 */
export function RecipeMark({ mark }: { readonly mark: RecipeArt["mark"] }) {
  return "glyph" in mark ? (
    <mark.glyph />
  ) : "brand" in mark ? (
    <BrandIcon brand={mark.brand} />
  ) : (
    <img src={mark.image} alt="" className={FIT[mark.fit]} />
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
      className={large ? "size-10 [&_svg]:size-5" : undefined}
    />
  );
}
