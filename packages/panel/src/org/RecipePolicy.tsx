import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import { orgRecipesQuery, recipesQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { useSetRecipePolicy } from "../api/orgAdmin.ts";
import { answered, remoteOf } from "../api/remote.ts";
import { useEdit } from "../api/seen.ts";
import { Badge } from "../ui/Badge.tsx";
import { Card, CardBody, CardHeader } from "../ui/Card.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { Checkbox } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Remote } from "../ui/Loaded.tsx";
import { Pills, type Choice } from "../ui/Pills.tsx";
import { FormDialog } from "./FormDialog.tsx";
import {
  allowedOf,
  allowedWords,
  ONLY_RECIPES,
  samePolicy,
  toggled,
  withAllowed,
  type Allowed,
  type Policy,
} from "./recipePolicy.ts";
import { shown } from "./tabs.ts";

type Organisation = Schemas["Organisation"];

const policyOf = (organisation: Organisation): Policy => organisation.recipePolicy;

/** Choosing waits for the recipe list, so it can start from every recipe. */
const allowedChoices = (listed: boolean): ReadonlyArray<Choice<Allowed>> => [
  { value: "all", label: "All recipes" },
  { value: "chosen", label: "Chosen recipes", disabled: !listed },
];

function RecipeChoices({
  draft,
  onChange,
}: {
  readonly draft: Policy;
  readonly onChange: (draft: Policy) => void;
}) {
  const query = useQuery(recipesQuery);
  const recipes = remoteOf(query, (data) => data.recipes);
  const every = answered(recipes) ? recipes.data.map((recipe) => recipe.id) : [];
  const chosen = draft.allowedRecipeIds;
  const label = useId();
  return (
    <div role="group" aria-labelledby={label} className="flex flex-col gap-2">
      <span id={label} className="text-xs text-muted-foreground">
        Allowed recipes
      </span>
      <Pills
        label="Allowed recipes"
        value={allowedOf(draft)}
        choices={allowedChoices(answered(recipes))}
        onChange={(next) => onChange(withAllowed(draft, next, every))}
      />
      {chosen === null ? (
        <p className="text-xs text-muted-foreground">
          New servers may run any recipe on this node, including ones added later.
        </p>
      ) : (
        <Remote
          data={recipes}
          retrying={query.isFetching}
          empty={
            <p className="text-sm text-muted-foreground">There are no recipes on this node yet.</p>
          }
        >
          {(list) => (
            <ul aria-label="Recipes" className="flex max-h-64 flex-col gap-2 overflow-y-auto py-1">
              {list.map((recipe) => (
                <li key={recipe.id} className="min-w-0">
                  <Checkbox
                    label={<span className="min-w-0 wrap-anywhere">{recipe.name}</span>}
                    checked={chosen.includes(recipe.id)}
                    onCheckedChange={() => onChange(toggled(draft, recipe.id))}
                  />
                </li>
              ))}
            </ul>
          )}
        </Remote>
      )}
      {chosen?.length === 0 ? (
        <p role="status" className="text-xs text-warning-foreground">
          None allowed: nobody can create a server from a recipe in this organisation.
        </p>
      ) : null}
    </div>
  );
}

function PolicyDialog({
  organisation,
  onClose,
}: {
  readonly organisation: Organisation;
  readonly onClose: () => void;
}) {
  const save = useSetRecipePolicy(organisation.id);
  const edit = useEdit(organisation, policyOf);
  const draft = edit.value;
  return (
    <FormDialog
      title="Edit recipes"
      description="What servers in this organisation may run."
      submitLabel="Save"
      pending={save.isPending}
      ready={!edit.moved && !samePolicy(draft, edit.base.recipePolicy)}
      error={save.error}
      onSubmit={() =>
        save.mutate(
          {
            recipesOnly: draft.recipesOnly,
            allowedRecipeIds: draft.allowedRecipeIds === null ? null : [...draft.allowedRecipeIds],
            revision: edit.revision,
          },
          { onSuccess: onClose },
        )
      }
      onClose={onClose}
    >
      <ChangedSince moved={edit.moved} onRestart={edit.restart} />
      <div className="flex flex-col gap-1">
        <Checkbox
          label="Only run recipes"
          checked={draft.recipesOnly}
          onCheckedChange={(checked) => edit.set({ ...draft, recipesOnly: checked })}
        />
        <p className="pl-6 text-xs text-muted-foreground">{ONLY_RECIPES}</p>
      </div>
      <RecipeChoices draft={draft} onChange={edit.set} />
    </FormDialog>
  );
}

function PolicyCard({ organisation }: { readonly organisation: Organisation }) {
  const gate = useCapability({ action: "org.setRecipePolicy", targets: { org: organisation.id } });
  const allowed = useQuery(orgRecipesQuery(organisation.id)).data?.recipes;
  const [editing, setEditing] = useState(false);
  const policy = organisation.recipePolicy;
  const names = new Map((allowed ?? []).map((recipe) => [recipe.id, recipe.name] as const));
  return (
    <Card>
      <CardHeader
        title="Recipes"
        description="Set by the node admin."
        actions={
          <GatedButton gate={gate} size="sm" onClick={() => setEditing(true)}>
            <Icon name="edit" />
            Edit recipes
          </GatedButton>
        }
      />
      <CardBody>
        <dl className="grid gap-4 sm:grid-cols-2">
          <div className="min-w-0">
            <dt className="text-xs text-muted-foreground">Only run recipes</dt>
            <dd className="mt-1 flex flex-col items-start gap-1 text-sm">
              <Badge tone={policy.recipesOnly ? "info" : "outline"}>
                {policy.recipesOnly ? "On" : "Off"}
              </Badge>
              {policy.recipesOnly ? (
                <span className="text-xs text-muted-foreground">{ONLY_RECIPES}</span>
              ) : null}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-xs text-muted-foreground">Allowed recipes</dt>
            <dd className="mt-1 text-sm wrap-anywhere">
              {policy.allowedRecipeIds !== null &&
              policy.allowedRecipeIds.length > 0 &&
              allowed === undefined
                ? "…"
                : allowedWords(policy, names)}
            </dd>
          </div>
        </dl>
      </CardBody>
      {editing ? (
        <PolicyDialog organisation={organisation} onClose={() => setEditing(false)} />
      ) : null}
    </Card>
  );
}

export function RecipePolicyCard({ organisation }: { readonly organisation: Organisation }) {
  const seen = useCapability({
    action: "config.read",
    targets: { scope: `org:${organisation.id}` },
  });
  return shown(seen) ? <PolicyCard organisation={organisation} /> : null;
}
