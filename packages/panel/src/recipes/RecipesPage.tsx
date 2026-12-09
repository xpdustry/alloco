import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapability, type Capability } from "../api/capabilities.ts";
import { recipesQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { nodeIdentityQuery } from "../api/node.ts";
import { useCreateRecipe } from "../api/orgAdmin.ts";
import { Link } from "../navigation/Link.tsx";
import { holdsOnNode } from "../navigation/me.ts";
import { navigate, paths } from "../navigation/router.ts";
import { FormDialog } from "../org/FormDialog.tsx";
import { Card } from "../ui/Card.tsx";
import { CodeArea } from "../ui/CodeArea.tsx";
import { SortedTable, Td, Tr } from "../ui/DataTable.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Page } from "../ui/Page.tsx";
import { Time } from "../ui/Time.tsx";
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

function RecipeRow({
  recipe,
  gate,
  onAsk,
}: {
  readonly recipe: Recipe;
  /** `null` for someone who only runs recipes: no row action. */
  readonly gate: Capability | null;
  readonly onAsk: (asking: Asking) => void;
}) {
  return (
    <Tr>
      <Td>
        <Link
          to={paths.recipe(recipe.id)}
          className="block font-medium underline-offset-4 hover:underline"
        >
          {recipe.name}
        </Link>
        <span className="block font-mono text-xs text-muted-foreground">{recipe.slug}</span>
      </Td>
      <Td className="text-xs">
        <ShareGroups groups={recipe.shareGroups} />
      </Td>
      <Td className="text-right text-xs text-muted-foreground tabular-nums">
        {recipe.latestRevision.number}
      </Td>
      <Td className="text-xs whitespace-nowrap text-muted-foreground">
        <Time at={recipe.latestRevision.createdAt} />
      </Td>
      {gate === null ? null : (
        <Td className="text-right">
          <GatedButton
            gate={gate}
            size="sm"
            variant="ghost"
            onClick={() => onAsk({ kind: "delete", recipe })}
          >
            Delete
          </GatedButton>
        </Td>
      )}
    </Tr>
  );
}

const COLUMNS = ["Recipe", "Share groups", { label: "Revision", end: true }, "Updated"] as const;

const RECIPE_SORTS = {
  Recipe: (recipe: Recipe) => recipe.name,
  Revision: (recipe: Recipe) => recipe.latestRevision.number,
  Updated: (recipe: Recipe) => Date.parse(recipe.latestRevision.createdAt),
};

export function RecipesPage({ me }: { readonly me: Schemas["Me"] }) {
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
      <Card>
        <Loaded query={recipes} className="m-4">
          {({ recipes: list }) =>
            list.length === 0 ? (
              gate === null ? (
                <EmptyState icon="file" title="No recipes to run yet">
                  None of your organisations runs a recipe yet. The node admin adds recipes and
                  chooses which ones each organisation can run.
                </EmptyState>
              ) : (
                <EmptyState icon="file" title="No recipes yet" />
              )
            ) : (
              <SortedTable
                columns={gate === null ? COLUMNS : [...COLUMNS, { label: "Actions", hidden: true }]}
                rows={list}
                sortBy={RECIPE_SORTS}
              >
                {(recipe) => (
                  <RecipeRow key={recipe.id} recipe={recipe} gate={gate} onAsk={setAsking} />
                )}
              </SortedTable>
            )
          }
        </Loaded>
      </Card>
      {asking === null ? null : asking.kind === "create" ? (
        <CreateRecipeDialog onClose={() => setAsking(null)} />
      ) : (
        <DeleteRecipeDialog recipe={asking.recipe} onClose={() => setAsking(null)} />
      )}
    </Page>
  );
}
