import { RecipeVariables, VariableValues } from "@alloco/contract/pure";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState, type ChangeEvent } from "react";

import { useCapability, type Capability } from "../api/capabilities.ts";
import { projectQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { recipeQuery, recipeRevisionQuery } from "../api/orgAdmin.ts";
import { isStale, ProblemError } from "../api/problem.ts";
import { answered, remoteOf } from "../api/remote.ts";
import { usePinnedOrNone } from "../api/seen.ts";
import {
  useEditVariables,
  VARIABLE_KEY,
  variablesQuery,
  type VariableOwner,
} from "../api/variables.ts";
import { PasswordInput } from "../auth/PasswordInput.tsx";
import { recipeFactsOf, recipeHintOf, type RecipeVariable } from "../projects/recipeFacts.ts";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { SortedTable, Td, Tr } from "../ui/DataTable.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Checkbox, Field, Input } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Remote } from "../ui/Loaded.tsx";
import { Menu } from "../ui/Menu.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Alert, AlertDescription, AlertTitle } from "../ui/reui/alert.tsx";
import { RecipeValueInput } from "./RecipeValueInput.tsx";
import { SecretValue } from "./SecretValue.tsx";

type Variable = Schemas["Variable"];

interface Row {
  readonly variable: Variable;
  readonly from: string | null;
  readonly owner: VariableOwner;
}

const MAX_VALUE = 65_536;

interface VariableDraft {
  readonly key: string;
  readonly secret: boolean;
  readonly value: string;
}

const keyProblem = (key: string, taken: ReadonlySet<string>) => {
  if (key === "") return null;
  if (!VARIABLE_KEY.test(key)) {
    return "Use letters, digits, and underscores, and do not start with a digit.";
  }
  return taken.has(key) ? "A variable with this name already exists." : null;
};

const valueProblem = (value: string) => {
  if (value.length > MAX_VALUE)
    return `Must be ${MAX_VALUE.toLocaleString("en")} characters or fewer.`;
  return VariableValues.isReserved(value) ? VariableValues.RESERVED_REFUSAL : null;
};

/** Whether a variable the recipe declares must be stored secret (`true`), plain (`false`), or either. */
const forcedSecretOf = (definition: RecipeVariable | undefined) => {
  if (definition === undefined) return undefined;
  if (definition.type !== "string") return false;
  return definition.secret ? true : undefined;
};

const typedProblem = (key: string, definition: RecipeVariable | undefined, value: string) => {
  const problem =
    definition === undefined ? undefined : RecipeVariables.valueProblem(key, definition, value);
  return problem === undefined ? null : `${problem}.`;
};

const checkDraft = (
  draft: VariableDraft,
  editing: Pick<Variable, "kind" | "value"> | null,
  taken: ReadonlySet<string>,
  definition: RecipeVariable | undefined,
) => {
  const key = draft.key.trim();
  const keyError = editing === null ? keyProblem(key, taken) : null;
  const typedError = typedProblem(key, definition, draft.value);
  const valueError = valueProblem(draft.value) ?? typedError;
  const secret = forcedSecretOf(definition) ?? draft.secret;
  const kind = secret ? "secret" : "value";
  const unchanged = editing?.kind === kind && editing.value === draft.value;
  const blankSecret = secret && draft.value === "";
  return {
    key,
    kind,
    keyError,
    valueError: editing === null && draft.value === "" ? null : valueError,
    valid: key !== "" && keyError === null && valueError === null && !unchanged && !blankSecret,
  } as const;
};

const titleOf = (editing: Variable | null) => {
  if (editing === null) return "Add variable";
  return editing.kind === "secret" ? `Replace ${editing.key}` : `Edit ${editing.key}`;
};

const valueHint = (owner: VariableOwner, replacing: boolean) => {
  if (replacing) return "The current value is hidden. Saving will replace it.";
  return owner.kind === "project"
    ? "Applies to all servers in this project unless overridden."
    : undefined;
};

const movedOf = (
  key: string,
  before: Variable | null,
  now: Variable | null,
  action: "save" | "remove",
): { readonly title: string; readonly detail: string | null } => {
  if (now === null) {
    return action === "save"
      ? { title: `${key} was removed`, detail: "Save to recreate it with your value." }
      : { title: `${key} was already removed`, detail: null };
  }
  const shown =
    now.kind === "secret" ? "The current value is secret." : `Current value: ${now.value ?? ""}.`;
  return {
    title: before === null ? `${key} was added while you were editing` : `${key} changed`,
    detail: action === "save" ? `${shown} Save to replace it with your value.` : shown,
  };
};

type Moved = ReturnType<typeof movedOf>;

const useBase = (
  owner: VariableOwner,
  key: string,
  initial: Variable | null,
  action: "save" | "remove",
) => {
  const client = useQueryClient();
  const pinned = usePinnedOrNone(initial);
  const { base } = pinned;
  const [moved, setMoved] = useState<Moved | null>(null);
  const reread = async (error: unknown) => {
    if (!isStale(error)) return;
    const fresh = await client
      .fetchQuery({ ...variablesQuery(owner), staleTime: 0 })
      .catch(() => undefined);
    if (fresh === undefined) return;
    const now = fresh.variables.find((variable) => variable.key === key) ?? null;
    setMoved(movedOf(key, base, now, action));
    pinned.rebase(now);
  };
  return { base, revision: pinned.revision, moved, reread };
};

function MovedNotice({ moved }: { readonly moved: Moved | null }) {
  return moved === null ? null : (
    <Alert variant="warning">
      <Icon name="alert" />
      <AlertTitle>{moved.title}</AlertTitle>
      {moved.detail === null ? null : (
        <AlertDescription className="wrap-anywhere">{moved.detail}</AlertDescription>
      )}
    </Alert>
  );
}

function RecipeHint({ definition }: { readonly definition: RecipeVariable }) {
  const hint = recipeHintOf(definition);
  return (
    <span className="flex flex-wrap gap-x-2">
      <span>{hint.type}</span>
      {hint.description === null ? null : <span className="wrap-anywhere">{hint.description}</span>}
    </span>
  );
}

function VariableDialog({
  owner,
  editing,
  initialKey,
  taken,
  definitions,
  onClose,
}: {
  readonly owner: VariableOwner;
  readonly editing: Variable | null;
  readonly initialKey: string;
  readonly taken: ReadonlySet<string>;
  readonly definitions: Definitions;
  readonly onClose: () => void;
}) {
  const formId = useId();
  const save = useEditVariables(owner, editing === null ? "Variable added" : "Variable saved");
  const [draft, setDraft] = useState<VariableDraft>({
    key: editing?.key ?? initialKey,
    secret: editing?.kind === "secret",
    value: editing?.value ?? "",
  });
  const based = useBase(owner, draft.key.trim(), editing, "save");
  const { base } = based;
  const definition = definitions.get(draft.key.trim());
  const checked = checkDraft(draft, base, taken, definition);
  const replacing = base?.kind === "secret";
  const forced = forcedSecretOf(definition);
  return (
    <Dialog
      open
      onClose={onClose}
      title={titleOf(editing)}
      description="Applies on the next start or restart."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="default"
            type="submit"
            form={formId}
            disabled={!checked.valid}
            loading={save.isPending}
          >
            {editing === null ? "Add" : "Save"}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!checked.valid) return;
          save.mutate(
            [
              {
                op: "set",
                key: checked.key,
                kind: checked.kind,
                value: draft.value,
                revision: based.revision,
              },
            ],
            { onSuccess: onClose, onError: (error) => void based.reread(error) },
          );
        }}
      >
        <MovedNotice moved={based.moved} />
        <Field label="Name" error={checked.keyError}>
          {(id, note) => (
            <Input
              id={id}
              data-autofocus={(editing === null && initialKey === "") || undefined}
              disabled={base !== null}
              spellCheck={false}
              className="font-mono"
              value={draft.key}
              placeholder="DATABASE_URL"
              aria-describedby={note}
              aria-invalid={checked.keyError !== null}
              onChange={(event) => setDraft({ ...draft, key: event.target.value.trim() })}
            />
          )}
        </Field>
        <Field
          label={replacing ? "New value" : "Value"}
          error={checked.valueError}
          hint={
            definition === undefined || replacing ? (
              valueHint(owner, replacing)
            ) : (
              <RecipeHint definition={definition} />
            )
          }
        >
          {(id, note) => {
            const autoFocus = editing !== null || initialKey !== "";
            if (definition !== undefined) {
              return (
                <RecipeValueInput
                  id={id}
                  aria-describedby={note}
                  autoFocus={autoFocus}
                  variable={definition}
                  secret={checked.kind === "secret"}
                  invalid={checked.valueError !== null}
                  value={draft.value}
                  onChange={(value) => setDraft({ ...draft, value })}
                />
              );
            }
            const props = {
              id,
              "data-autofocus": autoFocus || undefined,
              spellCheck: false,
              className: "font-mono",
              value: draft.value,
              "aria-describedby": note,
              "aria-invalid": checked.valueError !== null,
              onChange: (event: ChangeEvent<HTMLInputElement>) =>
                setDraft({ ...draft, value: event.target.value }),
            };
            return draft.secret ? (
              <PasswordInput autoComplete="new-password" toggleSubject="secret" {...props} />
            ) : (
              <Input autoComplete="off" {...props} />
            );
          }}
        </Field>
        {forced === false ? null : (
          <Checkbox
            label="Secret (encrypted, reveals logged in Activity)"
            checked={checked.kind === "secret"}
            disabled={replacing || forced === true}
            onCheckedChange={(checked) => setDraft({ ...draft, secret: checked })}
          />
        )}
        <ProblemBanner error={isStale(save.error) ? null : save.error} />
      </form>
    </Dialog>
  );
}

function RemoveDialog({
  owner,
  variable,
  onClose,
}: {
  readonly owner: VariableOwner;
  readonly variable: Variable;
  readonly onClose: () => void;
}) {
  const remove = useEditVariables(owner, "Variable removed");
  const based = useBase(owner, variable.key, variable, "remove");
  const { base } = based;
  return (
    <ConfirmDialog
      title={`Remove ${variable.key}?`}
      confirmLabel="Remove"
      pending={remove.isPending}
      confirmDisabled={base === null}
      error={isStale(remove.error) ? null : remove.error}
      onClose={onClose}
      onConfirm={() => {
        if (based.revision === null) return;
        remove.mutate([{ op: "remove", key: variable.key, revision: based.revision }], {
          onSuccess: onClose,
          onError: (error) => void based.reread(error),
        });
      }}
    >
      <MovedNotice moved={based.moved} />
      {variable.kind === "secret"
        ? "This secret will be permanently deleted. You will need to enter its value again to restore it."
        : "Running servers keep this variable until they next start or restart."}
    </ConfirmDialog>
  );
}

function ValueCell({ row }: { readonly row: Row }) {
  if (row.variable.kind === "secret") {
    return (
      <SecretValue
        key={`${row.variable.id}:${row.variable.revision}`}
        owner={row.owner}
        variable={row.variable}
      />
    );
  }
  return (
    <span
      className={cn(
        "block max-w-md truncate font-mono text-xs",
        row.from !== null && "text-muted-foreground",
      )}
    >
      {row.variable.value}
    </span>
  );
}

type Pending =
  | { readonly kind: "add"; readonly key: string }
  | { readonly kind: "edit" | "remove"; readonly variable: Variable }
  | null;

const actionsOf = (row: Row, onAct: (pending: Pending) => void) =>
  row.from === null
    ? [
        {
          key: "edit",
          label: row.variable.kind === "secret" ? "Replace…" : "Edit…",
          icon: "edit" as const,
          onSelect: () => onAct({ kind: "edit", variable: row.variable }),
        },
        {
          key: "remove",
          label: "Remove…",
          icon: "trash" as const,
          danger: true,
          onSelect: () => onAct({ kind: "remove", variable: row.variable }),
        },
      ]
    : [
        {
          key: "override",
          label: "Override…",
          icon: "plus" as const,
          onSelect: () => onAct({ kind: "add", key: row.variable.key }),
        },
      ];

function VariableRow({
  row,
  inherits,
  write,
  onAct,
}: {
  readonly row: Row;
  readonly inherits: boolean;
  readonly write: Capability;
  readonly onAct: (pending: Pending) => void;
}) {
  return (
    <Tr>
      <Td className={cn("font-mono text-xs", row.from !== null && "text-muted-foreground")}>
        {row.variable.key}
      </Td>
      <Td>
        <ValueCell row={row} />
      </Td>
      {inherits ? (
        <Td className="text-xs text-muted-foreground">{row.from ?? "This server"}</Td>
      ) : null}
      <Td className="text-right">
        {write.allowed ? (
          <Menu
            label={`Actions for ${row.variable.key}`}
            align="end"
            entries={actionsOf(row, onAct)}
          />
        ) : null}
      </Td>
    </Tr>
  );
}

function Dialogs({
  owner,
  pending,
  taken,
  definitions,
  onClose,
}: {
  readonly owner: VariableOwner;
  readonly pending: Pending;
  readonly taken: ReadonlySet<string>;
  readonly definitions: Definitions;
  readonly onClose: () => void;
}) {
  if (pending === null) return null;
  if (pending.kind === "remove") {
    return <RemoveDialog owner={owner} variable={pending.variable} onClose={onClose} />;
  }
  return (
    <VariableDialog
      owner={owner}
      editing={pending.kind === "edit" ? pending.variable : null}
      initialKey={pending.kind === "add" ? pending.key : ""}
      taken={taken}
      definitions={definitions}
      onClose={onClose}
    />
  );
}

type Definitions = ReadonlyMap<string, RecipeVariable>;

/** The recipe a server runs: its pinned revision, or the latest one before any pin. */
interface UnitRecipe {
  readonly id: string;
  readonly revision: string | null;
}

/** Typed inputs are a convenience: until the recipe reads, values take plain text and the node still checks them. */
const definitionsOf = (yaml: string | undefined): Definitions =>
  new Map(yaml === undefined ? [] : recipeFactsOf(yaml).variables.map((each) => [each.key, each]));

const useDefinitions = (recipe: UnitRecipe | undefined) => {
  const pinned = recipe?.revision ?? null;
  const revision = useQuery({
    ...recipeRevisionQuery(recipe?.id ?? "", pinned ?? ""),
    enabled: recipe !== undefined && pinned !== null,
  });
  const latest = useQuery({
    ...recipeQuery(recipe?.id ?? ""),
    enabled: recipe !== undefined && pinned === null,
  });
  return definitionsOf(
    pinned === null ? latest.data?.recipe.latestRevision.yaml : revision.data?.yaml,
  );
};

const NO_OWNER: VariableOwner = { kind: "project", id: "" };

const NO_VARIABLES: ReadonlyArray<Variable> = [];

const hidden = (error: unknown) =>
  error instanceof ProblemError && (error.status === 403 || error.status === 404);

const useInherited = (owner: VariableOwner, project: string | undefined) => {
  const parent: VariableOwner =
    owner.kind === "unit" && project !== undefined ? { kind: "project", id: project } : NO_OWNER;
  const enabled = parent.id !== "";
  const read = remoteOf(useQuery({ ...variablesQuery(parent), enabled }), (data) => data.variables);
  const named = useQuery({ ...projectQuery(parent.id), enabled });
  // oxlint-disable-next-line alloco/no-empty-query-fallback -- only the label: "Project" names the source until the project's name loads.
  const from = `Project ${named.data?.project.name ?? ""}`.trim();
  return {
    /** A server's table always has a Source column, so rows never jump from 3 to 4 columns. */
    inherits: enabled,
    loading: enabled && read.state === "loading",
    rows: (answered(read) ? read.data : []).map((variable) => ({ variable, from, owner: parent })),
    failure: read.state === "failed" && !hidden(read.error) ? read : null,
  };
};

const rowsOf = (
  owner: VariableOwner,
  own: ReadonlyArray<Variable>,
  inherited: ReadonlyArray<Row>,
): ReadonlyArray<Row> => {
  const keys = new Set(own.map((variable) => variable.key));
  return [
    ...own.map((variable) => ({ variable, from: null, owner })),
    ...inherited.filter((row) => !keys.has(row.variable.key)),
  ];
};

const COLUMNS = ["Name", "Value"] as const;

const LOADING = { state: "loading" } as const;

const VARIABLE_SORTS = {
  Name: (row: Row) => row.variable.key,
  Source: (row: Row) => row.from ?? "",
};
const ACTIONS = { label: "Actions", hidden: true } as const;

export function VariablesPanel({
  owner,
  project,
  recipe,
}: {
  readonly owner: VariableOwner;
  readonly project?: string;
  readonly recipe?: UnitRecipe | undefined;
}) {
  const variables = useQuery(variablesQuery(owner));
  const definitions = useDefinitions(recipe);
  const { rows: inherited, inherits, loading, failure } = useInherited(owner, project);
  const write = useCapability({
    action: "config.write",
    targets: { scope: `${owner.kind}:${owner.id}` },
  });
  const [pending, setPending] = useState<Pending>(null);
  const own = variables.data?.variables ?? NO_VARIABLES;
  const add = (
    <GatedButton gate={write} size="sm" onClick={() => setPending({ kind: "add", key: "" })}>
      <Icon name="plus" />
      Add variable
    </GatedButton>
  );
  return (
    <Card>
      <CardHeader title="Variables" actions={add} />
      {failure === null ? null : (
        <ProblemBanner
          className="m-4 mb-0"
          title="Could not load project variables"
          hint="Inherited variables are not shown."
          error={failure.error}
          onRetry={failure.retry}
        />
      )}
      <Remote
        data={
          loading
            ? LOADING
            : remoteOf(
                variables,
                (data) => data,
                () => false,
              )
        }
        retrying={variables.isFetching}
        className="m-4"
      >
        {() => {
          const rows = rowsOf(owner, own, inherited);
          return rows.length === 0 ? (
            <EmptyState icon="key" title="No variables yet" />
          ) : (
            <SortedTable
              columns={inherits ? [...COLUMNS, "Source", ACTIONS] : [...COLUMNS, ACTIONS]}
              rows={rows}
              sortBy={VARIABLE_SORTS}
            >
              {(row) => (
                <VariableRow
                  key={`${row.from ?? "own"}:${row.variable.key}`}
                  row={row}
                  inherits={inherits}
                  write={write}
                  onAct={setPending}
                />
              )}
            </SortedTable>
          );
        }}
      </Remote>
      <Dialogs
        owner={owner}
        pending={pending}
        taken={new Set(own.map((variable) => variable.key))}
        definitions={definitions}
        onClose={() => setPending(null)}
      />
    </Card>
  );
}
