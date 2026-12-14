import { useQuery } from "@tanstack/react-query";
import { Command, Plus } from "lucide-react";
import { useState } from "react";

import { AlertsBell } from "../alerts/AlertsBell.tsx";
import { useCapability, type Capability } from "../api/capabilities.ts";
import { recipesQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { holdsOnNode } from "../navigation/me.ts";
import { setPalette } from "../navigation/palette.ts";
import { navigate, paths } from "../navigation/router.ts";
import { Button } from "../ui/Button.tsx";
import { Card } from "../ui/Card.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Menu } from "../ui/Menu.tsx";
import { Page, ScreenHeading } from "../ui/Page.tsx";
import { Pills } from "../ui/Pills.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { SidebarTrigger, useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { formatRelative, useNow } from "../ui/Time.tsx";
import { profileOf } from "./catalogue.ts";
import { categoryOf, type Filter, FILTERS, filterRecipes } from "./categories.ts";
import { CreateRecipeDialog } from "./CreateRecipe.tsx";
import { DeleteRecipeDialog } from "./DeleteRecipe.tsx";
import { DeployButton, DeployNotice, type Deploy, useDeploy } from "./Deploy.tsx";
import { RECIPE_WRITE } from "./editor.ts";
import { NodeStream } from "./NodeStream.tsx";
import { RecipeIcon } from "./RecipeIcon.tsx";
import { RecipeResources } from "./RecipeResources.tsx";

type Recipe = Schemas["Recipe"];
type Asking =
  | { readonly kind: "create"; readonly source: Recipe | null }
  | { readonly kind: "delete"; readonly recipe: Recipe };
interface Controls {
  readonly gate: Capability | null;
  readonly deploy: Deploy;
  readonly onAsk: (asking: Asking) => void;
}

function RecipeRow({ recipe, gate, deploy, onAsk }: Controls & { readonly recipe: Recipe }) {
  const now = useNow();
  const revision = recipe.latestRevision;
  const profile = profileOf(revision);
  const description = profile.description || profile.image || recipe.slug;
  const refused = gate === null ? null : { disabled: !gate.allowed, reason: gate.reason };
  return (
    <li className="relative grid min-w-0 grid-cols-label-value items-center gap-x-1.5 gap-y-2 border-t px-4 py-3 transition-colors first:border-t-0 focus-within:bg-muted/40 hover:bg-muted/40 @xs:gap-x-3 @4xl:row-span-3 @4xl:grid-rows-subgrid @4xl:p-5 @4xl:even:border-l @4xl:nth-2:border-t-0">
      <div className="flex min-w-0 items-center gap-2 @xs:gap-3">
        <RecipeIcon recipe={recipe} />
        <div className="min-w-0">
          <Link
            to={paths.recipe(recipe.id)}
            className="block truncate text-sm font-semibold outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset md:font-medium @max-xl:line-clamp-2 @max-xl:wrap-anywhere @max-xl:whitespace-normal"
          >
            {recipe.name}
          </Link>
          <div className="hidden gap-2 text-xs text-muted-foreground @4xl:flex">
            <span>Revision {revision.number}</span>
            <time dateTime={revision.createdAt}>{formatRelative(revision.createdAt, now)}</time>
          </div>
          <span className="hidden truncate text-xs text-muted-foreground @xl:@max-4xl:block">
            {description}
          </span>
        </div>
      </div>
      <span className="col-span-2 row-start-2 line-clamp-2 text-xs wrap-anywhere text-muted-foreground max-md:leading-4.5 @xl:@max-4xl:hidden @4xl:my-1">
        {description}
      </span>
      <RecipeResources
        profile={profile}
        className="col-span-2 row-start-3 gap-x-4 max-md:justify-between @xl:@max-4xl:row-start-2 @xl:@max-4xl:pl-12 @4xl:gap-x-5"
      />
      <div className="relative col-start-2 row-start-1 flex items-center justify-end gap-1 text-foreground @max-sm:gap-0">
        <DeployButton recipe={recipe} deploy={deploy} />
        {refused === null ? null : (
          <Menu
            label={`Actions for ${recipe.name}`}
            align="end"
            className="text-muted-foreground pointer-coarse:size-10"
            entries={[
              {
                key: "edit",
                label: "Edit YAML",
                icon: "edit",
                onSelect: () => navigate(paths.recipe(recipe.id) + "?tab=yaml"),
                ...refused,
              },
              {
                key: "copy",
                label: "Duplicate",
                icon: "copy",
                onSelect: () => onAsk({ kind: "create", source: recipe }),
                ...refused,
              },
              {
                key: "delete",
                label: "Delete",
                icon: "trash",
                danger: true,
                group: "delete",
                onSelect: () => onAsk({ kind: "delete", recipe }),
                ...refused,
              },
            ]}
          />
        )}
      </div>
    </li>
  );
}

function Catalog({ list, ...controls }: Controls & { readonly list: ReadonlyArray<Recipe> }) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<Filter>("all");
  const kinds = new Set(list.map(categoryOf));
  const filter = category !== "all" && kinds.size > 1 && kinds.has(category) ? category : "all";
  const shown = filterRecipes(list, query, filter);
  const [first] = shown;
  return (
    <Card className="@container">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3 pointer-coarse:[&_button]:min-h-9">
        <QuickFilter
          label="Search recipes"
          placeholder="Find a recipe"
          className="min-w-0 flex-1 basis-40 @lg:max-w-80 pointer-coarse:h-10 pointer-coarse:[&_button]:size-10"
          value={query}
          onChange={setQuery}
          onOpenFirst={() => {
            if (first && query.trim()) navigate(paths.recipe(first.id));
          }}
        />
        {kinds.size > 1 ? (
          <Pills
            label="Category"
            value={filter}
            choices={FILTERS.filter((each) => each.value === "all" || kinds.has(each.value))}
            onChange={setCategory}
          />
        ) : null}
        <span className="text-xs text-muted-foreground tabular-nums" role="status">
          {shown.length === list.length ? list.length : `${shown.length} of ${list.length}`}{" "}
          {list.length === 1 ? "recipe" : "recipes"}
        </span>
      </div>
      {shown.length === 0 ? (
        <EmptyState
          icon="search"
          title="No matching recipes"
          action={
            <Button
              onClick={() => {
                setQuery("");
                setCategory("all");
              }}
            >
              Clear filters
            </Button>
          }
        />
      ) : (
        <ul className="grid @4xl:grid-cols-2">
          {shown.map((recipe) => (
            <RecipeRow key={recipe.id} recipe={recipe} {...controls} />
          ))}
        </ul>
      )}
    </Card>
  );
}

export function RecipesPage({
  me,
  org,
}: {
  readonly me: Schemas["Me"];
  readonly org: string | null;
}) {
  const mobile = useIsMobile();
  const recipes = useQuery(recipesQuery);
  const write = useCapability(RECIPE_WRITE);
  const gate = holdsOnNode(me, "node", "write") ? write : null;
  const deploy = useDeploy(org);
  const [asking, setAsking] = useState<Asking | null>(null);
  const create =
    gate === null ? null : (
      <GatedButton
        gate={gate}
        className="pointer-coarse:h-10"
        onClick={() => setAsking({ kind: "create", source: null })}
      >
        <Plus />
        <span>
          New<span className="max-[380px]:sr-only"> recipe</span>
        </span>
      </GatedButton>
    );
  return (
    <Page
      title="Recipes"
      headerClassName="flex-row flex-wrap items-center justify-between gap-2"
      actions={create}
      compactHeader={
        mobile && (
          <header className="flex min-h-13 items-center gap-1.5 px-1.5 pt-1">
            <SidebarTrigger className="size-11" />
            <ScreenHeading className="min-w-0 flex-1 text-base leading-5 font-semibold">
              Recipes
            </ScreenHeading>
            {create}
            <Button
              size="icon"
              variant="ghost"
              aria-label="Search all organisations"
              aria-haspopup="dialog"
              className="size-10"
              onClick={() => setPalette(true)}
            >
              <Command />
            </Button>
            {org ? <AlertsBell org={org} /> : null}
          </header>
        )
      }
    >
      <NodeStream me={me} cursor={recipes.data?.cursor} />
      <DeployNotice deploy={deploy} />
      <Loaded query={recipes}>
        {({ recipes: list }) =>
          list.length > 0 ? (
            <Catalog list={list} deploy={deploy} gate={gate} onAsk={setAsking} />
          ) : (
            <EmptyState icon="file" title="No recipes yet">
              {gate === null
                ? "Ask a node admin to make a recipe available."
                : "Add a recipe to reuse a server configuration."}
            </EmptyState>
          )
        }
      </Loaded>
      {asking === null ? null : asking.kind === "create" ? (
        <CreateRecipeDialog source={asking.source} onClose={() => setAsking(null)} />
      ) : (
        <DeleteRecipeDialog recipe={asking.recipe} onClose={() => setAsking(null)} />
      )}
    </Page>
  );
}
