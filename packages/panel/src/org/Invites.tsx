import { useQueries, useQuery } from "@tanstack/react-query";
import { Box, Folder, Server, X } from "lucide-react";
import { useId, useState } from "react";

import { rolesQuery } from "../api/auth.ts";
import {
  ALLOWED,
  CHECKING,
  type Capability,
  useCapabilities,
  useCapability,
} from "../api/capabilities.ts";
import { projectsQuery, unitQuery, unitsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import {
  invitesQuery,
  membershipsQuery,
  useCreateInvite,
  useWithdrawInvite,
} from "../api/orgAdmin.ts";
import { peopleQuery } from "../api/people.ts";
import { useHoldsOnNode, useMe } from "../navigation/me.ts";
import { REMOVE_MARK, useRowFocus } from "../projects/rowFocus.ts";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyValue } from "../ui/CopyValue.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Field, FormLabel, Select } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Group } from "../ui/Group.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Pills } from "../ui/Pills.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { RemoveButton } from "../ui/RemoveButton.tsx";
import { Checkbox } from "../ui/shadcn/checkbox.tsx";
import { Time, useNow } from "../ui/Time.tsx";
import { FormDialog } from "./FormDialog.tsx";
import {
  buildInvitePayload,
  combineInviteGates,
  inviteScopesOf,
  MAX_INVITE_SCOPES,
  previewScopeKindOf,
  setInviteScope,
  toggleInviteScope,
} from "./invites.ts";
import { inviteLinkOf, visibleInvites } from "./members.ts";
import { RoleIcon, RolePreview } from "./RoleAccess.tsx";
import { roleOptions, useGrantable } from "./RoleFields.tsx";
import {
  builtInRolesOf,
  homeScope,
  homeTargets,
  NODE_HOME,
  type RoleHome,
  roleNameOf,
  roleSummaryOf,
  viewerRoleOf,
} from "./roles.ts";
import { ScopeName } from "./ScopeName.tsx";

type Invite = Schemas["Invite"];
type Role = Schemas["Role"];
type ScopeMode = "org" | "specific";

const SCOPE_MODES: ReadonlyArray<{ readonly value: ScopeMode; readonly label: string }> = [
  { value: "org", label: "Entire organisation" },
  { value: "specific", label: "Projects & servers" },
];

const SEARCH_THRESHOLD = 6;

interface ScopeChoice {
  readonly scope: string;
  readonly kind: "project" | "unit";
  /** Full readable name used in chips, accessible labels, and search. */
  readonly label: string;
  /** Short name shown under its group header. */
  readonly display: string;
}

interface ScopeChoiceGroup {
  readonly heading: string;
  readonly items: ReadonlyArray<ScopeChoice>;
}

interface OrgScopeChoices {
  readonly groups: ReadonlyArray<ScopeChoiceGroup>;
  readonly all: ReadonlyArray<ScopeChoice>;
  readonly labels: ReadonlyMap<string, string>;
  readonly loading: boolean;
  readonly projectsLoading: boolean;
  readonly unitsLoading: boolean;
  readonly error: unknown;
  readonly retry: () => void;
}

const useOrgScopeChoices = (org: string, enabled: boolean): OrgScopeChoices => {
  const projectsQueryResult = useQuery({ ...projectsQuery(org), enabled });
  const projects = enabled ? projectsQueryResult.data?.projects : undefined;
  const unitQueries = useQueries({
    queries: (projects ?? []).map((project) => ({ ...unitsQuery(project.id), enabled })),
  });
  const groups: ScopeChoiceGroup[] = [];
  const all: ScopeChoice[] = [];
  const labels = new Map<string, string>([[`org:${org}`, "Entire organisation"]]);
  if (projects !== undefined && projects.length > 0) {
    const projectItems: ScopeChoice[] = projects.map((project) => {
      const scope = `project:${project.id}`;
      labels.set(scope, project.name);
      return { scope, kind: "project", label: project.name, display: project.name };
    });
    groups.push({ heading: "Projects", items: projectItems });
    all.push(...projectItems);
    projects.forEach((project, index) => {
      const units = unitQueries[index]?.data?.units;
      if (units === undefined || units.length === 0) return;
      const serverItems: ScopeChoice[] = units.map((unit) => {
        const scope = `unit:${unit.id}`;
        const label = `${project.name} › ${unit.name}`;
        labels.set(scope, label);
        return { scope, kind: "unit", label, display: unit.name };
      });
      groups.push({ heading: `Servers in ${project.name}`, items: serverItems });
      all.push(...serverItems);
    });
  }
  const projectsLoading = enabled && projectsQueryResult.isPending;
  const unitsLoading =
    enabled && projects !== undefined && unitQueries.some((query) => query.isPending);
  return {
    groups,
    all,
    labels,
    loading: projectsLoading || unitsLoading,
    projectsLoading,
    unitsLoading,
    error: enabled
      ? (projectsQueryResult.error ?? unitQueries.find((query) => query.isError)?.error ?? null)
      : null,
    retry: () => {
      if (projectsQueryResult.isError) void projectsQueryResult.refetch();
      for (const query of unitQueries) if (query.isError) void query.refetch();
    },
  };
};

/**
 * Allows opening the org invite dialog when the user can invite to the whole organisation or to
 * any visible project or server inside it. Keeps the org denial reason when none are allowed.
 */
export const useOrgInviteGate = (org: string): Capability => {
  const orgGate = useCapability({ action: "invite.create", targets: { scope: `org:${org}` } });
  const fallback = orgGate.state === "denied";
  const choices = useOrgScopeChoices(org, fallback);
  const checks: ReadonlyArray<Schemas["Check"]> = fallback
    ? choices.all.map(({ scope }) => ({ action: "invite.create", targets: { scope } }))
    : [];
  const scopeGates = useCapabilities(checks);
  if (!fallback) return orgGate;
  if (scopeGates.some((gate) => gate.allowed)) return ALLOWED;
  if (choices.loading || scopeGates.some((gate) => gate.state === "checking")) return CHECKING;
  if (choices.error !== null)
    return {
      state: "failed",
      allowed: false,
      reason: "Could not load projects and servers.",
      error: choices.error,
      retry: choices.retry,
    };
  return scopeGates.find((gate) => gate.state === "failed") ?? orgGate;
};

function UnitScopeLabel({ org, unit }: { readonly org: string; readonly unit: string }) {
  const snapshot = useQuery({ ...unitQuery(unit), retry: false });
  const projects = useQuery({ ...projectsQuery(org), enabled: org !== NODE_HOME });
  const found = snapshot.data?.unit;
  if (found === undefined) return <span className="font-mono text-2xs">{unit}</span>;
  const projectName = projects.data?.projects.find((each) => each.id === found.projectId)?.name;
  return projectName === undefined ? found.name : `${projectName} › ${found.name}`;
}

function InviteScopeChip({ home, scope }: { readonly home: RoleHome; readonly scope: string }) {
  const isUnit = scope.startsWith("unit:");
  const Glyph = scope === NODE_HOME ? Server : isUnit ? Box : Folder;
  return (
    <Badge
      tone="outline"
      className="h-auto max-w-full gap-1 py-0.5 text-xs font-normal wrap-anywhere whitespace-normal"
    >
      <Glyph aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      {isUnit ? (
        <UnitScopeLabel org={home} unit={scope.slice("unit:".length)} />
      ) : (
        <ScopeName org={home} scope={scope} plain wrap />
      )}
    </Badge>
  );
}

function InviteScopeList({
  home,
  scopes,
  className,
}: {
  readonly home: RoleHome;
  readonly scopes: ReadonlyArray<string>;
  readonly className?: string;
}) {
  return (
    <ul aria-label="Affected scopes" className={cn("flex flex-wrap gap-1.5", className)}>
      {scopes.map((scope) => (
        <li key={scope} className="max-w-full">
          <InviteScopeChip home={home} scope={scope} />
        </li>
      ))}
    </ul>
  );
}

function InviteLink({
  home,
  made,
  roles,
  onClose,
}: {
  readonly home: RoleHome;
  readonly made: Schemas["InviteCreated"];
  readonly roles: ReadonlyArray<Role> | undefined;
  readonly onClose: () => void;
}) {
  const list = useCapability({ action: "invite.list", targets: homeTargets(home) });
  const withdraw = useCapability({
    action: "invite.withdraw",
    targets: { resource: made.invite.id },
  });
  const [confirming, setConfirming] = useState(false);
  const scopes = inviteScopesOf(made.invite);
  if (confirming)
    return (
      <WithdrawDialog
        home={home}
        invite={made.invite}
        roles={roles}
        onClose={() => setConfirming(false)}
        onWithdrawn={onClose}
      />
    );
  return (
    <Dialog
      open
      onClose={onClose}
      title="Invite link created"
      description="Copy this link before closing. You won’t see it again."
      footer={
        <>
          {!list.allowed ? (
            <GatedButton variant="ghost" gate={withdraw} onClick={() => setConfirming(true)}>
              <Icon name="trash" />
              Withdraw
            </GatedButton>
          ) : null}
          <Button onClick={onClose}>Done</Button>
        </>
      }
    >
      <div className="mb-3 rounded-lg border border-border/70 bg-muted/25 px-3 py-2.5 text-sm">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <RoleIcon id={made.invite.roleId} className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="font-medium">{roleNameOf(roles, made.invite.roleId)}</span>
          {scopes.length === 1 ? (
            <>
              <span className="text-muted-foreground">{" on "}</span>
              <ScopeName org={home} scope={made.invite.scope} plain wrap />
            </>
          ) : (
            <span className="text-muted-foreground">on {scopes.length} scopes</span>
          )}
        </div>
        {scopes.length > 1 ? (
          <InviteScopeList home={home} scopes={scopes} className="mt-2 max-h-36 overflow-y-auto" />
        ) : null}
      </div>
      <CopyValue
        text={inviteLinkOf(globalThis.location.origin, made.code)}
        what="Invite link"
        long="frame"
      />
      {list.state === "denied" ? (
        <p className="mt-3 text-xs text-muted-foreground">
          You can’t view the organisation’s invites. After closing, ask an organisation owner to
          withdraw this link.
        </p>
      ) : null}
    </Dialog>
  );
}

function FixedRole({
  home,
  scope,
  roleId,
  roles,
  onRole,
}: {
  readonly home: RoleHome;
  readonly scope: string;
  readonly roleId: string;
  readonly roles: ReadonlyArray<Pick<Role, "id" | "name">>;
  readonly onRole: (id: string) => void;
}) {
  const PlaceIcon = scope === NODE_HOME ? Server : scope.startsWith("unit:") ? Box : Folder;
  return (
    <>
      <div className="flex min-w-0 items-center gap-2 text-sm font-medium">
        <PlaceIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        {scope === NODE_HOME ? "Node (all organisations)" : <ScopeName org={home} scope={scope} />}
      </div>
      <Field label="Role" hint={roleSummaryOf(roleId, scope) ?? undefined}>
        {(id, hint) => (
          <Select
            id={id}
            aria-describedby={hint}
            className="touch-target"
            value={roleId}
            options={roleOptions(roles, home)}
            onValueChange={onRole}
          />
        )}
      </Field>
    </>
  );
}

/** The box of what is picked, tall enough for two lines of it. */
const PICKED = "h-17 rounded-lg border border-dashed p-1.5 pointer-coarse:h-25";

function SelectedScopeChips({
  selected,
  labels,
  deniedScopes,
  onRemove,
  onClear,
}: {
  readonly selected: ReadonlyArray<string>;
  readonly labels: ReadonlyMap<string, string>;
  readonly deniedScopes: ReadonlySet<string>;
  readonly onRemove: (scope: string) => void;
  readonly onClear: () => void;
}) {
  const atLimit = selected.length >= MAX_INVITE_SCOPES;
  // As tall with none picked as with two lines of them, and it scrolls from there: a dialog that
  // grew would take the list above with it.
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex min-h-6 items-center justify-between gap-2 text-xs text-muted-foreground pointer-coarse:min-h-11">
        <span className="tabular-nums">
          {`${selected.length} of ${MAX_INVITE_SCOPES} selected${atLimit ? " (limit reached)" : ""}`}
        </span>
        {selected.length > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-muted-foreground"
            onClick={onClear}
          >
            Clear
          </Button>
        ) : null}
      </div>
      {selected.length === 0 ? (
        <p className={cn(PICKED, "grid place-items-center text-xs text-muted-foreground")}>
          {`Choose up to ${MAX_INVITE_SCOPES} projects or servers`}
        </p>
      ) : (
        <ul
          aria-label="Selected scopes"
          className={cn(
            PICKED,
            "flex flex-wrap content-start gap-1.5 overflow-y-auto pointer-coarse:gap-2",
          )}
        >
          {selected.map((scope) => {
            const label = labels.get(scope) ?? scope;
            const Glyph = scope.startsWith("unit:") ? Box : Folder;
            const denied = deniedScopes.has(scope);
            return (
              <li key={scope} className="max-w-full">
                <Badge
                  tone="outline"
                  className={cn(
                    "h-auto max-w-full gap-1 py-0.5 pr-1 text-xs font-normal wrap-anywhere whitespace-normal",
                    denied && "border-destructive/60 text-destructive",
                  )}
                >
                  <Glyph
                    aria-hidden
                    className={cn(
                      "size-3 shrink-0",
                      denied ? "text-destructive" : "text-muted-foreground",
                    )}
                  />
                  <span>{label}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${label}`}
                    className="touch-target inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground focus-ring hover:bg-muted hover:text-foreground pointer-coarse:size-8"
                    onClick={() => onRemove(scope)}
                  >
                    <X aria-hidden className="size-3" />
                  </button>
                </Badge>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function ScopeChecklist({
  groups,
  selected,
  deniedScopes,
  onSet,
}: {
  readonly groups: ReadonlyArray<ScopeChoiceGroup>;
  readonly selected: ReadonlyArray<string>;
  readonly deniedScopes: ReadonlySet<string>;
  readonly onSet: (scope: string, checked: boolean) => void;
}) {
  const listId = useId();
  const selectedSet = new Set(selected);
  const atLimit = selected.length >= MAX_INVITE_SCOPES;
  return (
    <div
      role="group"
      aria-label="Projects and servers"
      className="max-h-48 divide-y divide-border/50 overflow-y-auto rounded-lg border border-border/70"
    >
      {groups.length === 0 ? (
        <p className="px-3 py-4 text-center text-xs text-muted-foreground">
          No matching projects or servers.
        </p>
      ) : (
        groups.map((group) => (
          <div key={group.heading}>
            <div className="bg-muted/30 px-3 py-1.5 text-2xs font-medium text-muted-foreground">
              {group.heading}
            </div>
            <div className="divide-y divide-border/40">
              {group.items.map((item) => {
                const checked = selectedSet.has(item.scope);
                const disabled = !checked && atLimit;
                const denied = deniedScopes.has(item.scope);
                const Glyph = item.kind === "unit" ? Box : Folder;
                const itemId = `${listId}-${item.scope}`;
                return (
                  <div
                    key={item.scope}
                    className="relative flex items-center gap-2.5 px-3 text-sm hover:bg-muted/40 has-disabled:opacity-50"
                  >
                    <Checkbox
                      id={itemId}
                      className="z-1"
                      checked={checked}
                      disabled={disabled}
                      aria-label={item.label}
                      onCheckedChange={(next) => onSet(item.scope, next === true)}
                    />
                    {/* Stretched over the row, so a tap beside the small box still toggles it. */}
                    <label
                      htmlFor={itemId}
                      className={cn(
                        "flex min-w-0 flex-1 items-center gap-2 py-2 after:absolute after:inset-0 pointer-coarse:min-h-11",
                        disabled ? "cursor-not-allowed" : "cursor-pointer",
                      )}
                    >
                      <Glyph aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{item.display}</span>
                      {denied ? (
                        <span className="shrink-0 text-xs text-destructive">Not allowed</span>
                      ) : null}
                    </label>
                  </div>
                );
              })}
            </div>
          </div>
        ))
      )}
    </div>
  );
}

function ScopeOptions({
  choices,
  selected,
  deniedScopes,
  onSet,
}: {
  readonly choices: OrgScopeChoices;
  readonly selected: ReadonlyArray<string>;
  readonly deniedScopes: ReadonlySet<string>;
  readonly onSet: (scope: string, checked: boolean) => void;
}) {
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const filteredGroups =
    query === ""
      ? choices.groups
      : choices.groups
          .map((group) => ({
            ...group,
            items: group.items.filter(
              (item) =>
                item.label.toLowerCase().includes(query) ||
                group.heading.toLowerCase().includes(query),
            ),
          }))
          .filter((group) => group.items.length > 0);

  if (choices.error !== null)
    return (
      <ProblemBanner
        error={choices.error}
        title="Could not load projects and servers"
        onRetry={choices.retry}
      />
    );
  if (choices.projectsLoading)
    return <p className="text-xs text-muted-foreground">Loading projects and servers…</p>;
  if (choices.all.length === 0)
    return (
      <p className="text-xs text-muted-foreground">
        No projects or servers in this organisation yet.
      </p>
    );
  return (
    <>
      {choices.all.length > SEARCH_THRESHOLD ? (
        <QuickFilter
          label="Filter projects or servers"
          placeholder="Filter projects or servers…"
          value={search}
          onChange={setSearch}
        />
      ) : null}
      <ScopeChecklist
        groups={filteredGroups}
        selected={selected}
        deniedScopes={deniedScopes}
        onSet={onSet}
      />
      {choices.unitsLoading ? (
        <p className="text-xs text-muted-foreground">Loading servers…</p>
      ) : null}
    </>
  );
}

function OrgInviteScopePicker({
  mode,
  orgDisabled,
  selected,
  deniedScopes,
  choices,
  onMode,
  onSet,
  onRemove,
  onClear,
}: {
  readonly mode: ScopeMode;
  readonly orgDisabled: boolean;
  readonly selected: ReadonlyArray<string>;
  readonly deniedScopes: ReadonlySet<string>;
  readonly choices: OrgScopeChoices;
  readonly onMode: (mode: ScopeMode) => void;
  readonly onSet: (scope: string, checked: boolean) => void;
  readonly onRemove: (scope: string) => void;
  readonly onClear: () => void;
}) {
  const modeChoices = SCOPE_MODES.map((choice) =>
    choice.value === "org" ? { ...choice, disabled: orgDisabled } : choice,
  );
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-col gap-1.5 [&_button]:touch-target">
        <FormLabel>Scope</FormLabel>
        <Pills label="Scope" value={mode} choices={modeChoices} onChange={onMode} />
      </div>
      {mode === "org" ? (
        <p className="text-xs text-muted-foreground">
          Grants this role across the entire organisation.
        </p>
      ) : (
        <div className="flex flex-col gap-2 pointer-coarse:gap-3">
          <ScopeOptions
            choices={choices}
            selected={selected}
            deniedScopes={deniedScopes}
            onSet={onSet}
          />
          {/* Under the list, so a tick never moves what is ticked next. */}
          <SelectedScopeChips
            selected={selected}
            labels={choices.labels}
            deniedScopes={deniedScopes}
            onRemove={onRemove}
            onClear={onClear}
          />
        </div>
      )}
    </div>
  );
}

const useInviteChecks = (
  activeScopes: ReadonlyArray<string>,
  current: Pick<Role, "id"> | undefined,
  choices: OrgScopeChoices,
) => {
  const checks: ReadonlyArray<Schemas["Check"]> =
    current === undefined
      ? []
      : activeScopes.map((targetScope) => ({
          action: "invite.create",
          targets: { scope: targetScope, role: current.id },
        }));
  const scopeGates = useCapabilities(checks);
  const activeLabels = activeScopes.map(
    (targetScope) => choices.labels.get(targetScope) ?? targetScope,
  );
  const grant = combineInviteGates(scopeGates, activeLabels);
  const deniedScopes = new Set(
    activeScopes.filter((_, index) => scopeGates[index]?.state === "denied"),
  );
  return { grant, deniedScopes };
};

function InvitePermissions({
  rolesError,
  onRetryRoles,
  roleGate,
  current,
  previewScope,
  grant,
}: {
  readonly rolesError: unknown;
  readonly onRetryRoles: () => void;
  readonly roleGate: Capability;
  readonly current:
    | { readonly id: string; readonly permissions: ReadonlyArray<Schemas["Permission"]> }
    | undefined;
  readonly previewScope: string;
  readonly grant: Capability;
}) {
  return (
    <>
      {" "}
      {rolesError !== null ? (
        <ProblemBanner error={rolesError} title="Could not refresh roles" onRetry={onRetryRoles} />
      ) : null}
      {roleGate.state === "failed" ? (
        <ProblemBanner error={roleGate.error} onRetry={roleGate.retry} />
      ) : null}
      {current ? (
        <RolePreview role={current} scope={previewScope} />
      ) : (
        <p role="alert" className="text-sm text-destructive">
          This role is unavailable. Choose another role.
        </p>
      )}
      {grant.state === "denied" && current ? (
        <p role="alert" className="text-sm text-destructive">
          {grant.reason}
        </p>
      ) : null}
      {grant.state === "failed" ? (
        <ProblemBanner error={grant.error} onRetry={grant.retry} />
      ) : null}
    </>
  );
}

const useInviteSelection = (home: RoleHome, fixedScope: string | undefined) => {
  // A node role is held on the node alone: there is no place to pick.
  const fixed = home === NODE_HOME ? NODE_HOME : fixedScope;
  const orgBaseGate = useCapability(
    fixed === undefined ? { action: "invite.create", targets: { scope: homeScope(home) } } : null,
  );
  const choices = useOrgScopeChoices(home, fixed === undefined);
  const [modeChoice, setModeChoice] = useState<ScopeMode>("org");
  const [pickedScopes, setPickedScopes] = useState<ReadonlyArray<string>>([]);
  const [roleId, setRole] = useState<string>(() => viewerRoleOf(home));
  const mode: ScopeMode =
    orgBaseGate.state === "denied" || pickedScopes.length > 0 ? "specific" : modeChoice;
  const activeScopes =
    fixed !== undefined ? [fixed] : mode === "org" ? [homeScope(home)] : pickedScopes;
  return {
    fixed,
    orgBaseGate,
    choices,
    setModeChoice,
    pickedScopes,
    setPickedScopes,
    roleId,
    setRole,
    mode,
    activeScopes,
  };
};

function InviteForm({
  home,
  fixedScope,
  roles: listed,
  roleGate,
  rolesError,
  onRetryRoles,
  onMade,
  onClose,
}: {
  readonly home: RoleHome;
  readonly fixedScope?: string;
  readonly roles: ReadonlyArray<
    Pick<Role, "id" | "name"> & { readonly permissions: ReadonlyArray<Schemas["Permission"]> }
  >;
  readonly roleGate: Capability;
  readonly rolesError: unknown;
  readonly onRetryRoles: () => void;
  readonly onMade: (made: Schemas["InviteCreated"] | undefined) => void;
  readonly onClose: () => void;
}) {
  const create = useCreateInvite(home);
  const {
    fixed,
    orgBaseGate,
    choices,
    setModeChoice,
    pickedScopes,
    setPickedScopes,
    roleId,
    setRole,
    mode,
    activeScopes,
  } = useInviteSelection(home, fixedScope);
  // Asked where the invite lands first: each other place still answers for itself below.
  const lands = activeScopes[0] ?? homeScope(home);
  const roles =
    useGrantable(
      listed,
      (role) => ({ action: "invite.create", targets: { scope: lands, role } }),
      roleId,
    ) ?? listed;
  const current = roles.find((role) => role.id === roleId);
  const previewScope = previewScopeKindOf(activeScopes, homeScope(home));
  const { grant, deniedScopes } = useInviteChecks(activeScopes, current, choices);
  const payload = buildInvitePayload(activeScopes, roleId);
  const blocked = activeScopes.length === 0 ? "Select at least one project or server." : null;
  return (
    <FormDialog
      title={home === NODE_HOME ? "Invite to this node" : "Create invite link"}
      description="One use within 7 days. Replaces existing roles on the selected scopes."
      submitLabel="Create invite link"
      pending={create.isPending}
      ready={current !== undefined && payload !== null && !create.isPending}
      gate={grant}
      blocked={blocked}
      error={create.error}
      onSubmit={() => {
        if (payload !== null) create.mutate(payload, { onSuccess: onMade });
      }}
      onClose={onClose}
    >
      {fixed === undefined ? (
        <>
          <Field label="Role" hint={roleSummaryOf(roleId, previewScope) ?? undefined}>
            {(id, hint) => (
              <Select
                id={id}
                aria-describedby={hint}
                className="touch-target"
                value={roleId}
                options={roleOptions(roles, home)}
                onValueChange={setRole}
              />
            )}
          </Field>
          <OrgInviteScopePicker
            mode={mode}
            orgDisabled={orgBaseGate.state === "denied"}
            selected={pickedScopes}
            deniedScopes={deniedScopes}
            choices={choices}
            onMode={(next) => {
              if (next === "org") setPickedScopes([]);
              setModeChoice(next);
            }}
            onSet={(scope, checked) =>
              setPickedScopes((was) => setInviteScope(was, scope, checked))
            }
            onRemove={(scope) => setPickedScopes((was) => toggleInviteScope(was, scope))}
            onClear={() => setPickedScopes([])}
          />
        </>
      ) : (
        <FixedRole home={home} scope={fixed} roleId={roleId} roles={roles} onRole={setRole} />
      )}
      <InvitePermissions
        rolesError={rolesError}
        onRetryRoles={onRetryRoles}
        roleGate={roleGate}
        current={current}
        previewScope={previewScope}
        grant={grant}
      />
    </FormDialog>
  );
}

/** Invites into an organisation, or with `home` as `"node"` onto the node itself. */
export function InviteDialog({
  home,
  fixedScope,
  onClose,
}: {
  readonly home: RoleHome;
  readonly fixedScope?: string;
  readonly onClose: () => void;
}) {
  const roleGate = useCapability({ action: "role.list", targets: homeTargets(home) });
  const listed = useQuery({ ...rolesQuery(home), enabled: roleGate.allowed });
  const roles = (roleGate.allowed ? listed.data?.roles : undefined) ?? builtInRolesOf(home);
  const [created, setCreated] = useState<Schemas["InviteCreated"] | null>(null);
  return created === null ? (
    <InviteForm
      home={home}
      {...(fixedScope === undefined ? {} : { fixedScope })}
      roles={roles}
      roleGate={roleGate}
      rolesError={roleGate.allowed && listed.isError ? listed.error : null}
      onRetryRoles={() => void listed.refetch()}
      onMade={(made) => (made === undefined ? onClose() : setCreated(made))}
      onClose={onClose}
    />
  ) : (
    <InviteLink
      home={home}
      made={created}
      roles={roleGate.allowed ? listed.data?.roles : undefined}
      onClose={onClose}
    />
  );
}

const STATE_TONES: Readonly<Record<Invite["state"], BadgeTone>> = {
  pending: "info",
  used: "success",
  withdrawn: "neutral",
  expired: "outline",
};

const STATE_LABELS: Readonly<Record<Invite["state"], string>> = {
  pending: "Pending",
  used: "Used",
  withdrawn: "Withdrawn",
  expired: "Expired",
};

function InviteState({ invite }: { readonly invite: Invite }) {
  if (invite.state !== "pending") {
    return <Badge tone={STATE_TONES[invite.state]}>{STATE_LABELS[invite.state]}</Badge>;
  }
  return (
    <span className="col-start-1 inline-flex shrink-0 gap-1 text-xs whitespace-nowrap text-muted-foreground">
      Expires <Time at={invite.expiresAt} />
    </span>
  );
}

function InviteRow({
  home,
  invite,
  roles,
  author,
  onWithdraw,
}: {
  readonly home: RoleHome;
  readonly invite: Invite;
  readonly roles: ReadonlyArray<Role> | undefined;
  readonly author: string | undefined;
  readonly onWithdraw: () => void;
}) {
  const withdraw = useCapability({ action: "invite.withdraw", targets: { resource: invite.id } });
  const scopes = inviteScopesOf(invite);
  return (
    <li className="grid grid-cols-label-value items-center gap-x-3 gap-y-1 px-4 py-2.5 @md:flex">
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <RoleIcon id={invite.roleId} className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate font-medium">{roleNameOf(roles, invite.roleId)}</span>
          {scopes.length === 1 ? (
            <>
              <span className="shrink-0 text-muted-foreground">{" on "}</span>
              <ScopeName org={home} scope={invite.scope} plain />
            </>
          ) : (
            <span className="shrink-0 text-muted-foreground">on {scopes.length} scopes</span>
          )}
        </div>
        {scopes.length > 1 ? (
          <InviteScopeList home={home} scopes={scopes} className="mt-1.5" />
        ) : null}
        <div className="mt-1 flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
          Created by{" "}
          {author === undefined ? (
            <CopyValue text={invite.createdBy} what="Creator ID" />
          ) : (
            <span className="max-w-full truncate">{author}</span>
          )}
          <Time className="ml-1" at={invite.createdAt} />
        </div>
      </div>
      <InviteState invite={invite} />
      {invite.state === "pending" ? (
        <RemoveButton
          className="col-start-2 row-start-1 row-end-3 ml-auto"
          gate={withdraw}
          label={`Withdraw the ${roleNameOf(roles, invite.roleId)} invite`}
          {...REMOVE_MARK}
          onClick={onWithdraw}
        />
      ) : null}
    </li>
  );
}

function WithdrawDialog({
  home,
  invite,
  roles,
  onClose,
  onWithdrawn = onClose,
}: {
  readonly home: RoleHome;
  readonly invite: Invite;
  readonly roles: ReadonlyArray<Role> | undefined;
  readonly onClose: () => void;
  readonly onWithdrawn?: () => void;
}) {
  const withdraw = useWithdrawInvite(home);
  return (
    <ConfirmDialog
      title="Withdraw invite?"
      confirmLabel="Withdraw"
      pending={withdraw.isPending}
      error={withdraw.error}
      onClose={onClose}
      onConfirm={() => withdraw.mutate(invite.id, { onSuccess: onWithdrawn })}
    >
      <p>Its link gives {roleNameOf(roles, invite.roleId)} access to:</p>
      <InviteScopeList home={home} scopes={inviteScopesOf(invite)} />
      <p>It will stop working immediately.</p>
    </ConfirmDialog>
  );
}

// Reuse the people already visible here. A creator may since have left.
const useAuthors = (home: RoleHome, scope: string, invites: ReadonlyArray<Invite> | undefined) => {
  const me = useMe();
  const members = useQuery({ ...membershipsQuery(scope), enabled: home !== NODE_HOME });
  const authors = new Map<string, string>();
  if (home !== NODE_HOME && members.data) {
    for (const { person } of members.data.memberships) authors.set(person.id, person.username);
  }
  authors.set(me.person.id, "you");
  const lookup =
    useHoldsOnNode("members.read") &&
    invites?.some(({ createdBy }) => !authors.has(createdBy)) === true;
  const people = useQuery({ ...peopleQuery, enabled: lookup });
  if (lookup && people.data) {
    for (const person of people.data.people) {
      if (!authors.has(person.id)) authors.set(person.id, person.username);
    }
  }
  return authors;
};

interface InviteListProps {
  readonly home: RoleHome;
  readonly scope?: string;
}

function InviteList({ home, scope }: InviteListProps) {
  const invites = useQuery(invitesQuery(home));
  const roleGate = useCapability({ action: "role.list", targets: homeTargets(home) });
  const roles = useQuery({ ...rolesQuery(home), enabled: roleGate.allowed });
  const [withdrawing, setWithdrawing] = useState<Invite | null>(null);
  const focus = useRowFocus();
  const now = useNow();
  const links = invites.data && visibleInvites(invites.data.invites, scope, now);
  const authors = useAuthors(home, scope ?? homeScope(home), links);
  const title =
    scope === undefined
      ? "Invite links"
      : scope.startsWith("unit:")
        ? "Pending server invites"
        : "Pending project invites";
  if (!invites.isError && !links?.length && withdrawing === null) return null;
  return (
    <Group icon="link" title={title} count={links?.length}>
      <Loaded query={invites} className="m-4">
        {() =>
          !links?.length ? (
            <EmptyState icon="link" title="No invite links" />
          ) : (
            <ul
              ref={focus.list}
              aria-label={title}
              className="@container divide-y divide-border/60 text-sm"
            >
              {links.map((invite) => (
                <InviteRow
                  key={invite.id}
                  home={home}
                  invite={invite}
                  roles={roleGate.allowed ? roles.data?.roles : undefined}
                  author={authors.get(invite.createdBy)}
                  onWithdraw={() => setWithdrawing(invite)}
                />
              ))}
            </ul>
          )
        }
      </Loaded>
      {withdrawing === null ? null : (
        <WithdrawDialog
          home={home}
          invite={withdrawing}
          roles={roleGate.allowed ? roles.data?.roles : undefined}
          onClose={() => setWithdrawing(null)}
          onWithdrawn={() => {
            focus.removed(links?.findIndex(({ id }) => id === withdrawing.id) ?? 0);
            setWithdrawing(null);
          }}
        />
      )}
    </Group>
  );
}

export function InvitesCard(props: InviteListProps) {
  const gate = useCapability({ action: "invite.list", targets: homeTargets(props.home) });
  if (gate.state === "failed") return <ProblemBanner error={gate.error} onRetry={gate.retry} />;
  return gate.allowed ? <InviteList {...props} /> : null;
}
