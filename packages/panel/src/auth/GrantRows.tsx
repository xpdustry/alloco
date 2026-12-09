import { Button } from "../ui/Button.tsx";
import { Select } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { levelText } from "./GrantChips.tsx";
import {
  draftOf,
  type Grant,
  type GrantDraft,
  type LevelGrant,
  moveTo,
  placeLabel,
  placeOptions,
  roleOptions,
  takenBy,
} from "./grants.ts";
import type { GrantDirectory } from "./useGrantDirectory.ts";

export function GrantRows({
  directory,
  rows,
  fits,
  disabled,
  allowNone = false,
  onChange,
}: {
  readonly directory: GrantDirectory;
  readonly rows: ReadonlyArray<GrantDraft>;
  readonly fits: (grant: Grant) => boolean;
  readonly disabled: boolean;
  readonly allowNone?: boolean;
  readonly onChange: (rows: ReadonlyArray<GrantDraft>) => void;
}) {
  const set = (index: number, row: GrantDraft) =>
    onChange(rows.map((each, at) => (at === index ? row : each)));
  return (
    <div className="flex flex-col gap-3 sm:gap-2">
      {directory.failure === null ? null : (
        <ProblemBanner
          title="Some resources could not be loaded"
          hint="Only loaded resources are available."
          error={directory.failure.error}
          onRetry={directory.failure.retry}
        />
      )}
      {rows.length === 0 ? <p className="text-sm text-muted-foreground">No roles.</p> : null}
      {rows.map((row, index) => {
        const where = row.scope === "" ? "this scope" : placeLabel(directory.places, row.scope);
        return (
          <div
            key={row.key}
            className="flex flex-wrap items-center gap-2 border-b border-border/60 pb-3 last:border-0 last:pb-0 sm:flex-nowrap sm:border-0 sm:pb-0"
          >
            <Select
              aria-label="Scope"
              placeholder="Select a scope"
              className="w-auto min-w-0 flex-1"
              disabled={disabled}
              value={row.scope}
              options={placeOptions(directory.places, directory.orgs, takenBy(rows, index))}
              onValueChange={(scope) => set(index, moveTo(row, scope, directory.rolesOf(scope)))}
            />
            <Select
              aria-label={`Role for ${where}`}
              placeholder="Role"
              className="order-last w-full min-w-0 sm:order-none sm:w-40"
              disabled={disabled || row.scope === ""}
              value={row.roleId}
              options={roleOptions(directory.rolesOf(row.scope), (roleId) =>
                fits({ scope: row.scope, roleId }),
              )}
              onValueChange={(roleId) => set(index, { ...row, roleId })}
            />
            <Button
              variant="ghost"
              size="icon-sm"
              className="shrink-0 sm:order-last"
              aria-label={`Remove ${where}`}
              disabled={disabled || (rows.length === 1 && !allowNone)}
              onClick={() => onChange(rows.filter((_, at) => at !== index))}
            >
              <Icon name="close" />
            </Button>
          </div>
        );
      })}
      <Button
        variant="outline"
        size="sm"
        className="self-start"
        disabled={disabled}
        onClick={() => onChange([...rows, draftOf()])}
      >
        <Icon name="plus" />
        Add permission
      </Button>
    </div>
  );
}

/** Levels granted one by one, as a grant-extension link adds them: kept as they are, or removed. */
export function LevelGrantRows({
  directory,
  grants,
  disabled,
  onChange,
}: {
  readonly directory: GrantDirectory;
  readonly grants: ReadonlyArray<LevelGrant>;
  readonly disabled: boolean;
  readonly onChange: (grants: ReadonlyArray<LevelGrant>) => void;
}) {
  if (grants.length === 0) return null;
  return (
    <ul className="flex flex-col gap-2">
      {grants.map((grant, index) => {
        const what = `${levelText(grant)} on ${placeLabel(directory.places, grant.scope)}`;
        return (
          <li
            key={`${grant.scope}:${grant.category}`}
            className="flex items-center justify-between gap-2 text-sm"
          >
            <span className="min-w-0 break-words">{what}</span>
            <Button
              variant="ghost"
              size="icon-sm"
              className="shrink-0"
              aria-label={`Remove ${what}`}
              disabled={disabled}
              onClick={() => onChange(grants.filter((_, at) => at !== index))}
            >
              <Icon name="close" />
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
