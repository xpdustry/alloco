/** The way back to the recipes on a phone, where the shell's top bar gives way to the page's own. */
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { Icon } from "../ui/Icons.tsx";
import { ScreenHeading } from "../ui/Page.tsx";

export function BackToRecipes() {
  return (
    <Link
      to={paths.recipes}
      up
      aria-label="Back to recipes"
      className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground focus-ring active:bg-accent"
    >
      <Icon name="chevronLeft" className="size-5" />
    </Link>
  );
}

/** A recipe page's phone header: back, then its title. */
export function PhoneHeader({ title }: { readonly title: string }) {
  return (
    <header className="flex min-h-13 items-center gap-1.5 px-1.5 pt-1 desk:hidden">
      <BackToRecipes />
      <ScreenHeading className="min-w-0 flex-1 text-base leading-5 font-semibold wrap-anywhere">
        {title}
      </ScreenHeading>
    </header>
  );
}
