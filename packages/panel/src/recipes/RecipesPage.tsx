import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapabilities, useCapability, type Capability } from "../api/capabilities.ts";
import { orgRecipesQuery, projectsQuery, recipesQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { nodeIdentityQuery } from "../api/node.ts";
import { useCreateRecipe } from "../api/orgAdmin.ts";
import { Link } from "../navigation/Link.tsx";
import { holdsOnNode } from "../navigation/me.ts";
import { navigate, paths } from "../navigation/router.ts";
import { FormDialog } from "../org/FormDialog.tsx";
import { draftFromRecipe, type PortRoom } from "../projects/newServerDraft.ts";
import { useOrgPorts } from "../projects/PortFields.tsx";
import { recipeFactsOf } from "../projects/recipeFacts.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { CodeArea } from "../ui/CodeArea.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Menu } from "../ui/Menu.tsx";
import { Page } from "../ui/Page.tsx";
import { Pills } from "../ui/Pills.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/shadcn/input-group.tsx";
import { Time } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import {
  CATEGORY_LABELS,
  CATEGORY_TONES,
  categoryOf,
  type Filter,
  FILTERS,
  filterRecipes,
} from "./categories.ts";
import { DeleteRecipeDialog } from "./DeleteRecipe.tsx";
import { MAX_NAME, RECIPE_WRITE, yamlProblemOf } from "./editor.ts";
import { NodeStream } from "./NodeStream.tsx";
import { ShareGroups } from "./ShareGroups.tsx";

type Recipe = Schemas["Recipe"];

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/u;

interface Draft {
  readonly slug: string;
  readonly name: string;
  readonly yaml: string;
}

const slugError = (slug: string) =>
  slug === "" || SLUG.test(slug)
    ? null
    : "Use up to 63 lowercase letters, numbers, or hyphens, starting with a letter or number.";

const isReady = (draft: Draft) => {
  const name = draft.name.trim();
  return (
    name !== "" &&
    name.length <= MAX_NAME &&
    SLUG.test(draft.slug) &&
    yamlProblemOf(draft.yaml) === null
  );
};

function RecipeFields({
  draft,
  onChange,
}: {
  readonly draft: Draft;
  readonly onChange: (draft: Draft) => void;
}) {
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Slug" error={slugError(draft.slug)}>
          {(id, hint) => (
            <Input
              id={id}
              autoFocus
              aria-describedby={hint}
              placeholder="minecraft-paper"
              className="font-mono"
              value={draft.slug}
              onChange={(event) => onChange({ ...draft, slug: event.target.value })}
            />
          )}
        </Field>
        <Field label="Name">
          {(id) => (
            <Input
              id={id}
              maxLength={MAX_NAME}
              placeholder="Minecraft (Paper)"
              value={draft.name}
              onChange={(event) => onChange({ ...draft, name: event.target.value })}
            />
          )}
        </Field>
      </div>
      <Field label="Recipe YAML" error={draft.yaml === "" ? null : yamlProblemOf(draft.yaml)}>
        {(id, hint) => (
          <CodeArea
            id={id}
            describedBy={hint}
            label="Recipe YAML"
            filename="recipe.yaml"
            className="h-80"
            text={draft.yaml}
            readOnly={false}
            onChange={(yaml) => onChange({ ...draft, yaml })}
          />
        )}
      </Field>
    </>
  );
}

function CreateRecipeDialog({ onClose }: { readonly onClose: () => void }) {
  const create = useCreateRecipe();
  const [draft, setDraft] = useState<Draft>({ slug: "", name: "", yaml: "" });
  return (
    <FormDialog
      side="wide"
      title="New recipe"
      description="Available to every organisation on this node when creating servers."
      submitLabel="Add recipe"
      pending={create.isPending}
      ready={isReady(draft)}
      error={create.error}
      onSubmit={() =>
        create.mutate(
          { slug: draft.slug, name: draft.name.trim(), yaml: draft.yaml },
          {
            onSuccess: (made) => {
              onClose();
              if (made !== undefined) navigate(paths.recipe(made.id));
            },
          },
        )
      }
      onClose={onClose}
    >
      <RecipeFields draft={draft} onChange={setDraft} />
    </FormDialog>
  );
}

type Asking = { readonly kind: "create" } | { readonly kind: "delete"; readonly recipe: Recipe };

interface Deploy {
  readonly org: string;
  /** Recipes this organisation may run, once listed. */
  readonly offered: ReadonlySet<string> | undefined;
  /** Projects where this person may create a server. */
  readonly projects: ReadonlyArray<Schemas["Project"]>;
  readonly room: PortRoom;
}

const useDeploy = (org: string): Deploy => {
  const offered = useQuery(orgRecipesQuery(org)).data?.recipes;
  // oxlint-disable-next-line alloco/no-empty-query-fallback -- until projects load, Deploy links to the recipe instead; nothing is lost.
  const projects = useQuery(projectsQuery(org)).data?.projects ?? [];
  const gates = useCapabilities(
    projects.map((project) => ({ action: "unit.create", targets: { project: project.id } })),
  );
  const ports = useOrgPorts(org);
  return {
    org,
    offered: offered === undefined ? undefined : new Set(offered.map((recipe) => recipe.id)),
    projects: projects.filter((_, index) => gates[index]?.allowed === true),
    room: { ranges: ports.ranges ?? [], claims: ports.claims },
  };
};

const deployTo = (deploy: Deploy, recipe: Recipe, project: string) => {
  draftFromRecipe(
    project,
    recipe.latestRevision.id,
    recipeFactsOf(recipe.latestRevision.yaml),
    deploy.room,
  );
  navigate(paths.newServer(deploy.org, project));
};

function DeployButton({
  recipe,
  deploy,
}: {
  readonly recipe: Recipe;
  readonly deploy: Deploy | null;
}) {
  const runs = deploy !== null && deploy.offered?.has(recipe.id) === true;
  const projects = runs ? deploy.projects : [];
  const [only] = projects;
  if (deploy === null || only === undefined) {
    return (
      <Button size="sm" render={<Link to={paths.recipe(recipe.id)} />} nativeButton={false}>
        Details
      </Button>
    );
  }
  if (projects.length === 1) {
    return (
      <Button
        size="sm"
        aria-label={`Deploy ${recipe.name}`}
        onClick={() => deployTo(deploy, recipe, only.id)}
      >
        Deploy
      </Button>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button size="sm" aria-label={`Deploy ${recipe.name}`} />}>
        Deploy
        <Icon name="chevronDown" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto min-w-48">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Choose a project</DropdownMenuLabel>
          {projects.map((project) => (
            <DropdownMenuItem key={project.id} onClick={() => deployTo(deploy, recipe, project.id)}>
              <Icon name="folder" />
              <span className="truncate">{project.name}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function RecipeCard({
  recipe,
  gate,
  deploy,
  onAsk,
}: {
  readonly recipe: Recipe;
  /** `null` for someone who only runs recipes: no edit or delete. */
  readonly gate: Capability | null;
  readonly deploy: Deploy | null;
  readonly onAsk: (asking: Asking) => void;
}) {
  const category = categoryOf(recipe);
  const refused = gate === null ? null : { disabled: !gate.allowed, reason: gate.reason };
  return (
    <article
      aria-label={recipe.name}
      className="flex min-h-40 flex-col gap-3 rounded-xl bg-card p-4 ring-1 ring-foreground/10 transition-shadow focus-within:ring-foreground/25 hover:ring-foreground/25"
    >
      <div className="flex min-w-0 items-start gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
          <Icon name="file" />
        </span>
        <div className="min-w-0 flex-1">
          <Tooltip content={recipe.name} className="max-w-full">
            <Link
              to={paths.recipe(recipe.id)}
              className="block truncate text-sm font-medium underline-offset-4 hover:underline"
            >
              {recipe.name}
            </Link>
          </Tooltip>
          <span className="block truncate font-mono text-xs text-muted-foreground">
            {recipe.slug}
          </span>
        </div>
        <Badge tone={CATEGORY_TONES[category]} className="shrink-0">
          {CATEGORY_LABELS[category]}
        </Badge>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="tabular-nums">Revision {recipe.latestRevision.number}</span>
        <span>
          Updated <Time at={recipe.latestRevision.createdAt} />
        </span>
      </div>
      {recipe.shareGroups.length === 0 ? null : (
        <div className="text-xs">
          <ShareGroups groups={recipe.shareGroups} />
        </div>
      )}
      <div className="mt-auto flex items-center gap-2">
        <DeployButton recipe={recipe} deploy={deploy} />
        {refused === null ? null : (
          <Menu
            label={`Actions for ${recipe.name}`}
            align="end"
            className="ml-auto text-muted-foreground"
            entries={[
              {
                key: "edit",
                label: "Edit",
                icon: "edit",
                onSelect: () => navigate(paths.recipe(recipe.id)),
                ...refused,
              },
              {
                key: "delete",
                label: "Delete",
                icon: "trash",
                danger: true,
                onSelect: () => onAsk({ kind: "delete", recipe }),
                ...refused,
              },
            ]}
          />
        )}
      </div>
    </article>
  );
}

function NoMatch({
  query,
  filter,
  onClear,
}: {
  readonly query: string;
  readonly filter: Filter;
  readonly onClear: () => void;
}) {
  const label = FILTERS.find((each) => each.value === filter)?.label ?? "";
  return (
    <EmptyState
      icon="search"
      title={
        query.trim() === "" ? `No ${label} recipes yet.` : `No recipes match "${query.trim()}".`
      }
      action={<Button onClick={onClear}>Clear filters</Button>}
    />
  );
}

function Catalog({
  list,
  gate,
  deploy,
  onAsk,
}: {
  readonly list: ReadonlyArray<Recipe>;
  readonly gate: Capability | null;
  readonly deploy: Deploy | null;
  readonly onAsk: (asking: Asking) => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const shown = filterRecipes(list, query, filter);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <InputGroup className="max-w-sm min-w-56 flex-1">
          <InputGroupAddon>
            <Icon name="search" />
          </InputGroupAddon>
          <InputGroupInput
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setQuery("");
            }}
            placeholder="Search recipes"
            aria-label="Search recipes"
          />
        </InputGroup>
        <Pills label="Category" value={filter} choices={FILTERS} onChange={setFilter} />
      </div>
      {shown.length === 0 ? (
        <NoMatch
          query={query}
          filter={filter}
          onClear={() => {
            setQuery("");
            setFilter("all");
          }}
        />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {shown.map((recipe) => (
            <RecipeCard key={recipe.id} recipe={recipe} gate={gate} deploy={deploy} onAsk={onAsk} />
          ))}
        </div>
      )}
    </div>
  );
}

function Recipes({
  gate,
  deploy,
  onAsk,
}: {
  readonly gate: Capability | null;
  readonly deploy: Deploy | null;
  readonly onAsk: (asking: Asking) => void;
}) {
  const recipes = useQuery(recipesQuery);
  return (
    <Loaded query={recipes}>
      {({ recipes: list }) =>
        list.length > 0 ? (
          <Catalog list={list} gate={gate} deploy={deploy} onAsk={onAsk} />
        ) : gate === null ? (
          <EmptyState icon="file" title="No recipes to run yet">
            None of your organisations runs a recipe yet. The node admin adds recipes and chooses
            which ones each organisation can run.
          </EmptyState>
        ) : (
          <EmptyState icon="file" title="No recipes yet" />
        )
      }
    </Loaded>
  );
}

function DeployableRecipes(props: {
  readonly org: string;
  readonly gate: Capability | null;
  readonly onAsk: (asking: Asking) => void;
}) {
  return <Recipes gate={props.gate} deploy={useDeploy(props.org)} onAsk={props.onAsk} />;
}

export function RecipesPage({
  me,
  org,
}: {
  readonly me: Schemas["Me"];
  readonly org: string | null;
}) {
  const recipes = useQuery(recipesQuery);
  const nodeName = useQuery(nodeIdentityQuery).data?.node.name;
  const write = useCapability(RECIPE_WRITE);
  // Only who manages the node edits recipes: everyone else sees what their organisations run.
  const gate = holdsOnNode(me, "node", "write") ? write : null;
  const [asking, setAsking] = useState<Asking | null>(null);
  return (
    <Page
      title="Recipes"
      description={
        <>
          {nodeName === undefined ? null : <span>{nodeName}</span>}
          <span>
            {gate === null
              ? "Server templates your organisations can run. The node admin adds and edits recipes."
              : "Shared server templates across every organisation on this node. Only the node admin can create or edit recipes."}
          </span>
        </>
      }
      {...(gate === null
        ? {}
        : {
            actions: (
              <GatedButton
                gate={gate}
                variant="default"
                onClick={() => setAsking({ kind: "create" })}
              >
                <Icon name="plus" />
                New recipe
              </GatedButton>
            ),
          })}
    >
      <NodeStream me={me} cursor={recipes.data?.cursor} />
      {org === null ? (
        <Recipes gate={gate} deploy={null} onAsk={setAsking} />
      ) : (
        <DeployableRecipes org={org} gate={gate} onAsk={setAsking} />
      )}
      {asking === null ? null : asking.kind === "create" ? (
        <CreateRecipeDialog onClose={() => setAsking(null)} />
      ) : (
        <DeleteRecipeDialog recipe={asking.recipe} onClose={() => setAsking(null)} />
      )}
    </Page>
  );
}
