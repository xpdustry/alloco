import { Permissions } from "@alloco/contract/pure";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { ceilingIn, freeIn } from "../org/budget.ts";
import { BulletList } from "../ui/BulletList.tsx";
import { Button } from "../ui/Button.tsx";
import { Callout } from "../ui/Callout.tsx";
import { Checkbox, Field, Input } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ResourceSlider } from "../ui/ResourceSlider.tsx";
import { MEMORY_STOPS, stopsAround } from "../ui/sliderStops.ts";
import { ProcessAdvanced, TextArgs } from "../units/ProcessFields.tsx";
import { RecipeValueInput } from "../variables/RecipeValueInput.tsx";
import { sourceName, shortCommit } from "./buildView.ts";
import { fromRecipe, quick, recipeValueProblem, type Draft } from "./newServerDraft.ts";
import { checkLabelOf, type RecipeFacts, type RecipeVariable } from "./recipeFacts.ts";

export type Change = <K extends keyof Draft>(key: K, value: Draft[K]) => void;
export type Patch = (patch: Partial<Draft>) => void;

function Required() {
  return <span className="text-destructive"> *</span>;
}

const SECRETS_LABEL = Permissions.permissionOf("secrets.manage").label;

/** A variable's help, and what applies when a secret cannot be set by hand here. */
const hintOf = (variable: RecipeVariable, blockedSecret: boolean) => {
  const parts = [
    variable.description,
    variable.generated ? "Leave blank to generate a secret for this server." : "",
    blockedSecret
      ? variable.generated
        ? `Entering your own value takes “${SECRETS_LABEL}”, which you don't have here.`
        : `Setting this secret takes “${SECRETS_LABEL}”, which you don't have here.`
      : "",
  ].filter(Boolean);
  return parts.length === 0 ? undefined : parts.join(" ");
};

function RecipeValue({
  variable,
  value,
  secrets,
  onChange,
}: {
  readonly variable: RecipeVariable;
  readonly value: string;
  readonly secrets?: Capability | undefined;
  readonly onChange: (value: string) => void;
}) {
  const blockedSecret = variable.secret && secrets !== undefined && !secrets.allowed;
  const problem = recipeValueProblem(variable, value);
  const secretProblem =
    blockedSecret && value !== ""
      ? `Setting a secret takes “${SECRETS_LABEL}”, which you don't have here.`
      : null;
  const shown = secretProblem ?? (value === "" ? null : problem);
  if (variable.type === "boolean") {
    return (
      <div className="flex flex-col gap-1 sm:col-span-3">
        <RecipeValueInput
          variable={variable}
          value={value}
          onChange={onChange}
          invalid={shown !== null}
          label={
            <span>
              {checkLabelOf(variable)}
              {variable.required ? <Required /> : null}
            </span>
          }
        />
        {shown === null ? null : (
          <p role="alert" className="text-xs text-destructive">
            {shown}
          </p>
        )}
      </div>
    );
  }
  const label = (
    <span className="font-mono text-xs">
      {variable.key}
      {variable.required ? <Required /> : null}
    </span>
  );
  return (
    <Field
      label={label}
      hint={hintOf(variable, blockedSecret)}
      error={shown}
      className="sm:col-span-3"
    >
      {(id, hint) => (
        <RecipeValueInput
          id={id}
          aria-describedby={hint}
          variable={variable}
          value={value}
          disabled={blockedSecret && value === ""}
          onChange={onChange}
          invalid={secretProblem !== null || problem !== null}
        />
      )}
    </Field>
  );
}

function RecipeValues({
  variables,
  draft,
  secrets,
  set,
}: {
  readonly variables: ReadonlyArray<RecipeVariable>;
  readonly draft: Draft;
  readonly secrets?: Capability | undefined;
  readonly set: Change;
}) {
  if (variables.length === 0) return null;
  return (
    <>
      <h3 className="text-sm font-medium sm:col-span-3">Install values</h3>
      {variables.map((variable) => (
        <RecipeValue
          key={variable.key}
          variable={variable}
          value={draft.values[variable.key] ?? ""}
          secrets={secrets}
          onChange={(value) => set("values", { ...draft.values, [variable.key]: value })}
        />
      ))}
    </>
  );
}

function ImageField({ draft, set }: { readonly draft: Draft; readonly set: Change }) {
  return (
    <Field
      label="Image"
      className={
        draft.source === "image" ? "sm:col-span-3" : "sm:col-span-3 sm:@xl/form:col-span-2"
      }
    >
      {(id) => (
        <Input
          autoCapitalize="none"
          autoCorrect="off"
          id={id}
          className="font-mono"
          placeholder="ghcr.io/acme/web:1"
          value={draft.image}
          onChange={(event) => set("image", event.target.value)}
        />
      )}
    </Field>
  );
}

function Process({
  draft,
  build,
  set,
  patch,
}: {
  readonly draft: Draft;
  readonly build: Schemas["Build"] | undefined;
  readonly set: Change;
  readonly patch: Patch;
}) {
  return (
    <>
      {draft.source === "build" ? (
        <div className="flex min-w-0 flex-col gap-2 sm:col-span-3 sm:@xl/form:col-span-2">
          <span className="text-xs text-muted-foreground">Git build</span>
          <div className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 text-sm wrap-anywhere">
            <span className="font-medium">
              {build ? sourceName(build.repository) : draft.build}
            </span>
            <span className="font-mono text-xs text-muted-foreground">{build?.ref}</span>
            {build?.commit ? (
              <span className="font-mono text-xs">{shortCommit(build.commit)}</span>
            ) : null}
          </div>
        </div>
      ) : draft.source === "preset" ? (
        <ImageField draft={draft} set={set} />
      ) : null}
      <TextArgs label="Command" value={draft.command} onChange={(value) => set("command", value)} />
      <ProcessAdvanced text={draft} patch={patch} />
    </>
  );
}

function Memory({
  usage,
  draft,
  set,
}: {
  readonly usage: Schemas["OrganisationUsage"] | undefined;
  readonly draft: Draft;
  readonly set: Change;
}) {
  return (
    <ResourceSlider
      label="Memory"
      unit="GiB"
      className="sm:col-span-3"
      stops={stopsAround(MEMORY_STOPS, ceilingIn(usage, "memoryMiB"), draft.memoryGiB)}
      available={freeIn(usage, "memoryMiB", 0)}
      value={draft.memoryGiB}
      onChange={(memoryGiB) => set("memoryGiB", memoryGiB)}
    />
  );
}

export function CustomizeLink({ onCustomize }: { readonly onCustomize: () => void }) {
  return (
    <Button size="sm" variant="outline" className="w-fit max-w-full" onClick={onCustomize}>
      <Icon name="sliders" />
      Customize resources & network
    </Button>
  );
}

export function BasicsStep({
  draft,
  set,
  patch,
  usage,
  recipeVariables,
  recipeKind,
  recipeNotes = [],
  build,
  secrets,
  onCustomize,
}: {
  readonly draft: Draft;
  readonly set: Change;
  readonly patch: Patch;
  readonly usage: Schemas["OrganisationUsage"] | undefined;
  readonly recipeVariables: ReadonlyArray<RecipeVariable>;
  readonly recipeKind: RecipeFacts["kind"] | undefined;
  /** What the picked recipe says to know before and after the server starts. */
  readonly recipeNotes?: ReadonlyArray<string> | undefined;
  readonly build: Schemas["Build"] | undefined;
  readonly secrets?: Capability | undefined;
  readonly onCustomize: () => void;
}) {
  const recipe = fromRecipe(draft);
  return (
    <div className="grid gap-4 sm:grid-cols-3">
      {recipe && recipeNotes.length > 0 ? (
        <Callout tone="info" title="Good to know" className="sm:col-span-3">
          <BulletList lines={recipeNotes} />
        </Callout>
      ) : null}
      {draft.source === "image" ? <ImageField draft={draft} set={set} /> : null}
      <Field
        label="Name"
        className={
          recipe || draft.source === "image" ? "sm:col-span-3" : "@max-xl/form:sm:col-span-3"
        }
      >
        {(id) => (
          <Input
            autoCapitalize="none"
            autoCorrect="off"
            id={id}
            placeholder={recipe && recipeKind === "game" ? "survival" : "web"}
            value={draft.name}
            onChange={(event) => set("name", event.target.value)}
          />
        )}
      </Field>
      {recipe ? (
        <RecipeValues variables={recipeVariables} draft={draft} secrets={secrets} set={set} />
      ) : (
        <Process draft={draft} build={build} set={set} patch={patch} />
      )}
      {quick(draft) ? <Memory usage={usage} draft={draft} set={set} /> : null}
      <Checkbox
        className="sm:col-span-3"
        label="Start server after creation"
        checked={draft.start}
        onCheckedChange={(start) => set("start", start)}
      />
      {quick(draft) ? (
        <div className="sm:col-span-3">
          <CustomizeLink onCustomize={onCustomize} />
        </div>
      ) : null}
    </div>
  );
}
