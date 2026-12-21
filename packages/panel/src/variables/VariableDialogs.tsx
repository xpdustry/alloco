import { Permissions, RecipeVariables, VariableValues } from "@alloco/contract/pure";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { isStale } from "../api/problem.ts";
import { usePinnedOrNone } from "../api/seen.ts";
import {
  useEditVariables,
  VARIABLE_KEY,
  variablesQuery,
  type VariableOwner,
} from "../api/variables.ts";
import { PasswordInput } from "../auth/PasswordInput.tsx";
import { allOf } from "../org/gates.ts";
import { recipeHintOf, type RecipeVariable } from "../projects/recipeFacts.ts";
import { Button } from "../ui/Button.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Checkbox, Field, Input, Textarea } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Alert, AlertDescription, AlertTitle } from "../ui/reui/alert.tsx";
import { RecipeValueInput } from "./RecipeValueInput.tsx";

type Variable = Schemas["Variable"];
type Definitions = ReadonlyMap<string, RecipeVariable>;

export type Pending =
  | { readonly kind: "add" }
  | { readonly kind: "override" | "edit"; readonly variable: Variable }
  | { readonly kind: "remove"; readonly variable: Variable; readonly override: boolean };

/** Whether each kind of variable may be written here: editing settings gives plain ones only. */
export type Writes = Readonly<Record<Variable["kind"], Capability>>;

const TAKES = {
  value: Permissions.permissionOf("settings.write").label,
  secret: Permissions.permissionOf("secrets.manage").label,
} as const;

/** What a new variable starts as: what may be written, or like the project's own of its name. */
const startsSecret = (writes: Writes, inherited: Variable | undefined) =>
  writes.value.allowed === writes.secret.allowed
    ? inherited?.kind === "secret"
    : writes.secret.allowed;

const MAX_VALUE = 65_536;

interface VariableDraft {
  readonly key: string;
  readonly secret: boolean | undefined;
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
  secretFirst: boolean,
) => {
  const key = draft.key.trim();
  const keyError = editing === null ? keyProblem(key, taken) : null;
  const typedError = typedProblem(key, definition, draft.value);
  const valueError = valueProblem(draft.value) ?? typedError;
  const secret =
    forcedSecretOf(definition) ?? (editing?.kind === "secret" || (draft.secret ?? secretFirst));
  const kind = secret ? "secret" : "value";
  const unchanged = editing?.kind === kind && editing.value === draft.value;
  const blankSecret = secret && draft.value === "";
  return {
    key,
    kind,
    keyError,
    valueError,
    valid: key !== "" && keyError === null && valueError === null && !unchanged && !blankSecret,
  } as const;
};

const titleOf = (pending: SaveAction) => {
  if (pending.kind === "add") return "Add variable";
  const { variable } = pending;
  if (pending.kind === "override") return `Override ${variable.key}`;
  return variable.kind === "secret" ? `Replace ${variable.key}` : `Edit ${variable.key}`;
};

const saveLabelOf = (override: boolean, editing: boolean) => {
  if (override) return "Override";
  return editing ? "Save" : "Add";
};

const appliesTo = (owner: VariableOwner, override: boolean) => {
  if (owner.kind === "project")
    return "Servers use this value on their next start unless they override it.";
  if (override) return "Applies only to this server on its next start.";
  return "Takes effect the next time this server starts.";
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

/** Warns when the recipe runs its own fixed value of `name`, whatever this one is: never showing it. */
function HiddenNotice({
  name,
  fixed,
}: {
  readonly name: string;
  readonly fixed: ReadonlySet<string>;
}) {
  if (!fixed.has(name)) return null;
  return (
    <Alert variant="warning">
      <Icon name="alert" />
      <AlertTitle className="wrap-anywhere">The recipe fixes {name}</AlertTitle>
      <AlertDescription>
        This server runs its recipe&apos;s own value of {name}, so this one has no effect while it
        stays on this revision.
      </AlertDescription>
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

function ValueField({
  definition,
  autoFocus,
  replacing,
  secret,
  error,
  value,
  onChange,
}: {
  readonly definition: RecipeVariable | undefined;
  readonly autoFocus: boolean;
  readonly replacing: boolean;
  readonly secret: boolean;
  readonly error: string | null;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const label = replacing ? "New secret value" : definition?.secret ? "Secret value" : "Value";
  return (
    <Field
      label={label}
      error={error}
      hint={definition === undefined ? undefined : <RecipeHint definition={definition} />}
    >
      {(id, note) => {
        if (!secret && (definition === undefined || definition.type === "string")) {
          return (
            <Textarea
              id={id}
              data-autofocus={autoFocus || undefined}
              spellCheck={false}
              rows={1}
              className="field-sizing-content max-h-40 min-h-8 py-1.5 text-sm md:text-sm"
              autoComplete="off"
              aria-describedby={note}
              aria-invalid={error !== null}
              placeholder={definition?.defaultValue ?? ""}
              value={value}
              onChange={(event) => onChange(event.target.value)}
            />
          );
        }
        if (definition !== undefined) {
          return (
            <RecipeValueInput
              id={id}
              aria-describedby={note}
              autoFocus={autoFocus}
              variable={definition}
              secret={secret}
              invalid={error !== null}
              value={value}
              onChange={onChange}
            />
          );
        }
        return (
          <PasswordInput
            id={id}
            data-autofocus={autoFocus || undefined}
            spellCheck={false}
            className="font-mono"
            autoComplete="new-password"
            toggleSubject="secret"
            value={value}
            aria-describedby={note}
            aria-invalid={error !== null}
            onChange={(event) => onChange(event.target.value)}
          />
        );
      }}
    </Field>
  );
}

type OnSaved = (key: string, kind: Variable["kind"]) => void;

type SaveAction = Exclude<Pending, { readonly kind: "remove" }>;

const renameDraft = (
  draft: VariableDraft,
  key: string,
  masked: boolean,
  definition: RecipeVariable | undefined,
): VariableDraft => {
  // Renaming a draft must never expose text already entered in a password field.
  if (masked && forcedSecretOf(definition) === false) return { key, value: "", secret: undefined };
  return { ...draft, key, secret: draft.secret || undefined };
};

function NameField({
  value,
  error,
  disabled,
  onChange,
}: {
  readonly value: string;
  readonly error: string | null;
  readonly disabled: boolean;
  readonly onChange: (key: string) => void;
}) {
  return (
    <Field label="Name" error={error}>
      {(id, note) => (
        <Input
          id={id}
          data-autofocus
          disabled={disabled}
          spellCheck={false}
          className="font-mono"
          value={value}
          placeholder="DATABASE_URL"
          aria-describedby={note}
          aria-invalid={error !== null}
          onChange={(event) => onChange(event.target.value.trim())}
        />
      )}
    </Field>
  );
}

/** Whether the variable is stored secret, with why the other kind is not on offer. */
function SecretChoice({
  secret,
  writes,
  onChange,
}: {
  readonly secret: boolean;
  readonly writes: Writes;
  readonly onChange: (secret: boolean) => void;
}) {
  const noteId = useId();
  // The kind it would change to.
  const next = secret ? "value" : "secret";
  const other = writes[next];
  return (
    <div className="flex flex-col gap-1">
      <Checkbox
        label={
          <span className="flex flex-wrap items-baseline gap-x-2">
            Secret
            <span className="text-xs text-muted-foreground">Activity records who reveals it.</span>
          </span>
        }
        checked={secret}
        disabled={!other.allowed}
        aria-describedby={other.allowed ? undefined : noteId}
        onCheckedChange={(checked) => onChange(checked)}
      />
      {other.allowed ? null : (
        <p id={noteId} className="pl-6 text-xs text-pretty text-muted-foreground">
          {other.state === "denied"
            ? `A ${secret ? "plain" : "secret"} variable takes “${TAKES[next]}”, which you don't have here.`
            : other.reason}
        </p>
      )}
    </div>
  );
}

function VariableDialog({
  owner,
  writes,
  pending,
  projectValues,
  taken,
  definitions,
  fixed,
  onSaved,
  onClose,
}: {
  readonly owner: VariableOwner;
  readonly writes: Writes;
  readonly pending: SaveAction;
  readonly projectValues: ReadonlyMap<string, Variable>;
  readonly taken: ReadonlySet<string>;
  readonly definitions: Definitions;
  readonly fixed: ReadonlySet<string>;
  readonly onSaved: OnSaved;
  readonly onClose: () => void;
}) {
  const formId = useId();
  const editing = pending.kind === "edit" ? pending.variable : null;
  const initial = pending.kind === "add" ? null : pending.variable;
  const save = useEditVariables(owner, editing === null ? "Variable added" : "Variable saved");
  const [draft, setDraft] = useState<VariableDraft>({
    key: initial?.key ?? "",
    secret: initial === null ? undefined : initial.kind === "secret",
    value: initial?.value ?? "",
  });
  const based = useBase(owner, draft.key.trim(), editing, "save");
  const { base } = based;
  const definition = definitions.get(draft.key.trim());
  const inherited = projectValues.get(draft.key);
  const override =
    pending.kind === "override" || (pending.kind === "add" && inherited !== undefined);
  const checked = checkDraft(draft, base, taken, definition, startsSecret(writes, inherited));
  // Replacing a variable of the other kind takes the right to both, as the node asks.
  const gate = allOf([writes[checked.kind], writes[base?.kind ?? checked.kind]]);
  const replacing = base?.kind === "secret";
  const forced = forcedSecretOf(definition);
  return (
    <Dialog
      open
      onClose={onClose}
      title={titleOf(pending)}
      description={appliesTo(owner, override)}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <GatedButton
            gate={gate}
            variant="default"
            type="submit"
            form={formId}
            disabled={!checked.valid}
            loading={save.isPending}
          >
            {saveLabelOf(override, editing !== null)}
          </GatedButton>
        </>
      }
    >
      <form
        id={formId}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!checked.valid || !gate.allowed) return;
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
            {
              onSuccess: () => onSaved(checked.key, checked.kind),
              onError: (error) => void based.reread(error),
            },
          );
        }}
      >
        <MovedNotice moved={based.moved} />
        <HiddenNotice name={draft.key.trim()} fixed={fixed} />
        {pending.kind === "add" ? (
          <NameField
            value={draft.key}
            error={checked.keyError}
            disabled={base !== null}
            onChange={(key) =>
              setDraft(renameDraft(draft, key, checked.kind === "secret", definitions.get(key)))
            }
          />
        ) : null}
        <ValueField
          definition={definition}
          autoFocus={pending.kind !== "add"}
          replacing={replacing}
          secret={checked.kind === "secret"}
          error={checked.valueError}
          value={draft.value}
          onChange={(value) => setDraft({ ...draft, value, secret: checked.kind === "secret" })}
        />
        {forced !== undefined || replacing ? null : (
          <SecretChoice
            secret={checked.kind === "secret"}
            writes={writes}
            onChange={(secret) => setDraft({ ...draft, secret })}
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
  override,
  onClose,
}: {
  readonly owner: VariableOwner;
  readonly variable: Variable;
  readonly override: boolean;
  readonly onClose: () => void;
}) {
  const remove = useEditVariables(owner, override ? "Override removed" : "Variable removed");
  const based = useBase(owner, variable.key, variable, "remove");
  const { base } = based;
  return (
    <ConfirmDialog
      title={override ? `Use the project value for ${variable.key}?` : `Remove ${variable.key}?`}
      confirmLabel={override ? "Remove override" : "Remove"}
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
      {override
        ? "This removes the server’s override. The project value takes effect on the next start."
        : "Running servers keep their current value until they restart."}
      {variable.kind === "secret" ? " You’ll need to enter the secret again to restore it." : null}
    </ConfirmDialog>
  );
}

export function VariableDialogs({
  owner,
  writes,
  pending,
  taken,
  definitions,
  fixed,
  projectValues,
  onSaved,
  onClose,
}: {
  readonly owner: VariableOwner;
  readonly writes: Writes;
  readonly pending: Pending;
  readonly taken: ReadonlySet<string>;
  readonly definitions: Definitions;
  /** The names the server's recipe fixes (`runtime.env`). */
  readonly fixed: ReadonlySet<string>;
  readonly onSaved: OnSaved;
  readonly projectValues: ReadonlyMap<string, Variable>;
  readonly onClose: () => void;
}) {
  if (pending.kind === "remove") {
    return (
      <RemoveDialog
        owner={owner}
        variable={pending.variable}
        override={pending.override}
        onClose={onClose}
      />
    );
  }
  return (
    <VariableDialog
      owner={owner}
      writes={writes}
      pending={pending}
      taken={taken}
      definitions={definitions}
      fixed={fixed}
      projectValues={projectValues}
      onSaved={onSaved}
      onClose={onClose}
    />
  );
}
