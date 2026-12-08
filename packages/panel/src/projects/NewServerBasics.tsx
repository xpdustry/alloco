import type { Schemas } from "../api/client.ts";
import { ceilingIn, freeIn } from "../org/budget.ts";
import { Button } from "../ui/Button.tsx";
import { Checkbox, Field, Input } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ResourceSlider } from "../ui/ResourceSlider.tsx";
import { MEMORY_STOPS, stopsAround } from "../ui/sliderStops.ts";
import { ProcessAdvanced, TextArgs } from "../units/ProcessFields.tsx";
import { RecipeValueInput } from "../variables/RecipeValueInput.tsx";
import { buildLabel } from "./buildView.ts";
import { kindOf, quick, recipeValueProblem, type Draft } from "./newServerDraft.ts";
import { checkLabelOf, type RecipeVariable } from "./recipeFacts.ts";

export type Change = <K extends keyof Draft>(key: K, value: Draft[K]) => void;
export type Patch = (patch: Partial<Draft>) => void;

function Required() {
  return <span className="text-destructive"> *</span>;
}

function RecipeValue({
  variable,
  value,
  onChange,
}: {
  readonly variable: RecipeVariable;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const problem = recipeValueProblem(variable, value);
  const shown = value === "" ? null : problem;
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
      hint={variable.description || undefined}
      error={shown}
      className="sm:col-span-3"
    >
      {(id, hint) => (
        <RecipeValueInput
          id={id}
          aria-describedby={hint}
          variable={variable}
          value={value}
          onChange={onChange}
          invalid={problem !== null}
        />
      )}
    </Field>
  );
}

function RecipeValues({
  variables,
  draft,
  set,
}: {
  readonly variables: ReadonlyArray<RecipeVariable>;
  readonly draft: Draft;
  readonly set: Change;
}) {
  if (variables.length === 0) {
    return (
      <p className="text-sm text-muted-foreground sm:col-span-3">
        This recipe requires no install values.
      </p>
    );
  }
  return (
    <>
      <h3 className="text-sm font-medium sm:col-span-3">Install values</h3>
      {variables.map((variable) => (
        <RecipeValue
          key={variable.key}
          variable={variable}
          value={draft.values[variable.key] ?? ""}
          onChange={(value) => set("values", { ...draft.values, [variable.key]: value })}
        />
      ))}
    </>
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
        <Field label="Image" className="sm:col-span-3" hint="Built from Git in this project.">
          {(id, hint) => (
            <Input
              id={id}
              readOnly
              aria-describedby={hint}
              className="font-mono"
              value={build === undefined ? draft.build : buildLabel(build)}
            />
          )}
        </Field>
      ) : (
        <Field label="Image" className="sm:col-span-3">
          {(id) => (
            <Input
              id={id}
              className="font-mono"
              placeholder="ghcr.io/acme/web:1"
              value={draft.image}
              onChange={(event) => set("image", event.target.value)}
            />
          )}
        </Field>
      )}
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
    <Button size="sm" variant="ghost" className="w-fit text-muted-foreground" onClick={onCustomize}>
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
  build,
  onCustomize,
}: {
  readonly draft: Draft;
  readonly set: Change;
  readonly patch: Patch;
  readonly usage: Schemas["OrganisationUsage"] | undefined;
  readonly recipeVariables: ReadonlyArray<RecipeVariable>;
  readonly build: Schemas["Build"] | undefined;
  readonly onCustomize: () => void;
}) {
  const game = kindOf(draft) === "game";
  return (
    <div className="grid gap-4 sm:grid-cols-3">
      <Field label="Name" className="sm:col-span-2">
        {(id) => (
          <Input
            id={id}
            placeholder={game ? "survival" : "web"}
            value={draft.name}
            onChange={(event) => set("name", event.target.value)}
          />
        )}
      </Field>
      {game ? (
        <RecipeValues variables={recipeVariables} draft={draft} set={set} />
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
