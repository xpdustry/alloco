import { useQuery } from "@tanstack/react-query";

import { useCapability } from "../api/capabilities.ts";
import { orgRecipesQuery, recipesQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { useSetRecipePolicy } from "../api/orgAdmin.ts";
import { answered, remoteOf } from "../api/remote.ts";
import { useEdit } from "../api/seen.ts";
import { Callout } from "../ui/Callout.tsx";
import { Checkbox } from "../ui/Field.tsx";
import { FieldRow, WideRow } from "../ui/FieldRow.tsx";
import { Remote } from "../ui/Loaded.tsx";
import { Pills, type Choice } from "../ui/Pills.tsx";
import { SettingsForm } from "../ui/SettingsForm.tsx";
import { SettingsGroup } from "../ui/SettingsGroup.tsx";
import { Switch } from "../ui/shadcn/switch.tsx";
import {
  allowedCount,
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

const ONLY_LABEL = "Only run recipes";
const ALLOWED_LABEL = "Allowed recipes";

const policyOf = (organisation: Organisation): Policy => organisation.recipePolicy;

/** Choosing waits for the recipe list, so it can start from every recipe. */
const allowedChoices = (listed: boolean): ReadonlyArray<Choice<Allowed>> => [
  { value: "all", label: "All recipes" },
  { value: "chosen", label: "Chosen recipes", disabled: !listed },
];

function ChosenRecipes({
  draft,
  onChange,
}: {
  readonly draft: Policy;
  readonly onChange: (draft: Policy) => void;
}) {
  const query = useQuery(recipesQuery);
  return (
    <WideRow>
      <Remote
        data={remoteOf(query, (data) => data.recipes)}
        retrying={query.isFetching}
        empty={
          <p className="text-sm text-muted-foreground">There are no recipes on this node yet.</p>
        }
      >
        {(list) => (
          <ul aria-label="Recipes" className="grid gap-2 sm:grid-cols-2">
            {list.map((recipe) => (
              <li key={recipe.id} className="min-w-0">
                <Checkbox
                  label={<span className="min-w-0 wrap-anywhere">{recipe.name}</span>}
                  checked={draft.allowedRecipeIds?.includes(recipe.id) === true}
                  onCheckedChange={() => onChange(toggled(draft, recipe.id))}
                />
              </li>
            ))}
          </ul>
        )}
      </Remote>
      {draft.allowedRecipeIds?.length === 0 ? (
        <Callout inline tone="warning">
          None allowed: nobody can create a server from a recipe in this organisation.
        </Callout>
      ) : null}
    </WideRow>
  );
}

function PolicyForm({
  organisation,
  ready,
}: {
  readonly organisation: Organisation;
  /** Whether the person's right to change it is known. */
  readonly ready: boolean;
}) {
  const save = useSetRecipePolicy(organisation.id);
  const edit = useEdit(organisation, policyOf);
  const recipes = remoteOf(useQuery(recipesQuery), (data) => data.recipes);
  const every = answered(recipes) ? recipes.data.map((recipe) => recipe.id) : [];
  const draft = edit.value;
  return (
    <SettingsForm
      name="Recipes"
      dirty={!samePolicy(draft, edit.base.recipePolicy)}
      moved={edit.moved}
      save={save}
      onSave={() =>
        save.mutateAsync(
          {
            recipesOnly: draft.recipesOnly,
            allowedRecipeIds: draft.allowedRecipeIds === null ? null : [...draft.allowedRecipeIds],
            revision: edit.revision,
          },
          { onSuccess: edit.restart },
        )
      }
      onReset={edit.restart}
    >
      <FieldRow inline label={ONLY_LABEL} description={ONLY_RECIPES}>
        {(id, describedBy) => (
          <Switch
            id={id}
            aria-describedby={describedBy}
            disabled={!ready}
            checked={draft.recipesOnly}
            onCheckedChange={(checked) => edit.set({ ...draft, recipesOnly: checked })}
          />
        )}
      </FieldRow>
      <FieldRow
        label={ALLOWED_LABEL}
        description={
          draft.allowedRecipeIds === null
            ? "New servers may run any recipe on this node, including ones added later."
            : "New servers may run only the recipes ticked below."
        }
      >
        <Pills
          label={ALLOWED_LABEL}
          value={allowedOf(draft)}
          choices={allowedChoices(ready && answered(recipes))}
          onChange={(next) => edit.set(withAllowed(draft, next, every))}
        />
      </FieldRow>
      {draft.allowedRecipeIds === null ? null : <ChosenRecipes draft={draft} onChange={edit.set} />}
    </SettingsForm>
  );
}

function PolicyFacts({ organisation }: { readonly organisation: Organisation }) {
  const allowed = useQuery(orgRecipesQuery(organisation.id)).data?.recipes;
  const policy = organisation.recipePolicy;
  const names = new Map((allowed ?? []).map((recipe) => [recipe.id, recipe.name] as const));
  const naming = allowed === undefined && (policy.allowedRecipeIds?.length ?? 0) > 0;
  return (
    <>
      <FieldRow
        label={ONLY_LABEL}
        description={ONLY_RECIPES}
        value={policy.recipesOnly ? "On" : "Off"}
      />
      <FieldRow
        label={ALLOWED_LABEL}
        description={naming ? "…" : allowedWords(policy, names)}
        value={allowedCount(policy)}
      />
    </>
  );
}

export function RecipePolicyCard({ organisation }: { readonly organisation: Organisation }) {
  const seen = useCapability({
    action: "config.read",
    targets: { scope: `org:${organisation.id}` },
  });
  const gate = useCapability({ action: "org.setRecipePolicy", targets: { org: organisation.id } });
  if (!shown(seen)) return null;
  return (
    <SettingsGroup title="Recipes">
      {gate.state === "denied" ? (
        <PolicyFacts organisation={organisation} />
      ) : (
        <PolicyForm organisation={organisation} ready={gate.allowed} />
      )}
    </SettingsGroup>
  );
}
