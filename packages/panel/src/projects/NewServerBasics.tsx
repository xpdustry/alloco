import type { Schemas } from "../api/client.ts";
import { ceilingIn, freeIn } from "../org/budget.ts";
import { Button } from "../ui/Button.tsx";
import { Checkbox, Field, Input, Textarea } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ResourceSlider } from "../ui/ResourceSlider.tsx";
import { MEMORY_STOPS, stopsAround } from "../ui/sliderStops.ts";
import { ARGS_HINT } from "../units/ChangeDialogs.tsx";
import { RecipeValueInput } from "../variables/RecipeValueInput.tsx";
import { Advanced } from "./Advanced.tsx";
import { buildLabel } from "./buildView.ts";
import { kindOf, quick, recipeValueProblem, type Draft } from "./newServerDraft.ts";
import { checkLabelOf, type RecipeVariable } from "./recipeFacts.ts";
import { DEFAULT_OWNER, ownerOf } from "./volumeCap.ts";

export type Change = <K extends keyof Draft>(key: K, value: Draft[K]) => void;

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

function TextArgs({
  label,
  value,
  onChange,
  hint = ARGS_HINT,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly hint?: string;
}) {
  return (
    <Field label={label} className="sm:col-span-3" hint={hint}>
      {(id, describedBy) => (
        <Textarea
          id={id}
          rows={3}
          spellCheck={false}
          className="font-mono"
          aria-describedby={describedBy}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}

const advancedSummary = (draft: Draft) => {
  const parts = [
    draft.user.trim() === "" ? "image default user" : `UID ${draft.user}`,
    ...(draft.entrypoint.trim() === "" ? [] : ["entrypoint"]),
    ...(draft.workingDir.trim() === "" ? [] : [draft.workingDir.trim()]),
    ...(draft.console ? ["console"] : []),
  ];
  return parts.join(", ");
};

function ProcessAdvanced({ draft, set }: { readonly draft: Draft; readonly set: Change }) {
  const invalid = draft.user.trim() !== "" && ownerOf(draft.user) === null;
  return (
    <Advanced className="sm:col-span-3" summary={advancedSummary(draft)}>
      <TextArgs
        label="Entrypoint"
        value={draft.entrypoint}
        onChange={(value) => set("entrypoint", value)}
      />
      <Field label="Working directory" className="sm:col-span-2">
        {(id) => (
          <Input
            id={id}
            className="font-mono"
            placeholder="Image default"
            value={draft.workingDir}
            onChange={(event) => set("workingDir", event.target.value)}
          />
        )}
      </Field>
      <Field
        label="Run as UID / GID"
        error={invalid ? "Enter a whole number (0 or higher)." : null}
        hint={`Leave blank to use the image's default user, or ${DEFAULT_OWNER}:${DEFAULT_OWNER} if none is set or it defaults to root.`}
      >
        {(id, hint) => (
          <Input
            id={id}
            type="number"
            min="0"
            placeholder="Auto (from image)"
            aria-describedby={hint}
            aria-invalid={invalid || undefined}
            value={draft.user}
            onChange={(event) => set("user", event.target.value)}
          />
        )}
      </Field>
      <TextArgs
        label="Writable scratch paths"
        hint="One path per line. The root filesystem is read-only; /tmp, /run, and /var/tmp are writable by default."
        value={draft.tmpfs}
        onChange={(value) => set("tmpfs", value)}
      />
      <Checkbox
        className="sm:col-span-3"
        label="Attach interactive console (accepts commands from the panel)"
        checked={draft.console}
        onCheckedChange={(console) => set("console", console)}
      />
    </Advanced>
  );
}

function Process({
  draft,
  build,
  set,
}: {
  readonly draft: Draft;
  readonly build: Schemas["Build"] | undefined;
  readonly set: Change;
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
      <ProcessAdvanced draft={draft} set={set} />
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
  usage,
  recipeVariables,
  build,
  onCustomize,
}: {
  readonly draft: Draft;
  readonly set: Change;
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
        <Process draft={draft} build={build} set={set} />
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
