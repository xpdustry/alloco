import { MissingRights } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { useId, useState, type ReactNode } from "react";

import { rolesQuery } from "../api/auth.ts";
import type { Schemas } from "../api/client.ts";
import { useGrantMembership, useRemoveMembership, useUpdateMembership } from "../api/orgAdmin.ts";
import {
  peopleQuery,
  useCreatePerson,
  useResetPassword,
  useRevokePersonSessions,
  useUpdatePerson,
  useViewAs,
} from "../api/people.ts";
import { PasswordInput } from "../auth/PasswordInput.tsx";
import { MIN_PASSWORD } from "../auth/setup.ts";
import { useHoldsOnNode } from "../navigation/me.ts";
import { InviteDialog, InvitesCard } from "../org/Invites.tsx";
import { PersonLabel } from "../org/MemberRow.tsx";
import { RoleHolds, RoleIcon } from "../org/RoleAccess.tsx";
import { roleOptions } from "../org/RoleFields.tsx";
import { NODE_BUILT_IN_ROLES, NODE_HOME, roleNameOf, roleOf, roleSummaryOf } from "../org/roles.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { SortedTable, Td, Tr } from "../ui/DataTable.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Field, Input, Select } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Popover, PopoverTrigger, PopoverContent, PopoverTitle } from "../ui/shadcn/popover.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { Time } from "../ui/Time.tsx";

type Person = Schemas["Person"];

interface AskProps {
  readonly person: Person;
  readonly me: string;
  readonly onClose: () => void;
}

const USERNAME = /^[a-z0-9][a-z0-9._-]{1,31}$/u;

/** What is wrong with a username typed so far, said so it can be fixed without the rules in sight; one still too short to save is only unfinished. */
const usernameProblem = (name: string): string | null => {
  if (name === "" || USERNAME.test(name)) return null;
  if (/[A-Z]/u.test(name)) return "Use lowercase letters only.";
  if (!/^[a-z0-9]/u.test(name)) return "Start with a letter or number.";
  if (/[^a-z0-9._-]/u.test(name))
    return "Use only letters, numbers, dots, hyphens, or underscores.";
  return name.length > 32 ? "Use at most 32 characters." : null;
};

function PasswordField({
  label,
  value,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const short = value !== "" && value.length < MIN_PASSWORD;
  return (
    <Field
      label={label}
      hint={`At least ${MIN_PASSWORD} characters. Share this password directly; it will not be shown again.`}
      error={
        short ? `Must be at least ${MIN_PASSWORD} characters (${value.length} entered).` : null
      }
    >
      {(id, hint) => (
        <PasswordInput
          id={id}
          strength
          autoComplete="new-password"
          aria-describedby={hint}
          aria-invalid={short || undefined}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}

function DialogFooter({
  formId,
  label,
  pending,
  ready,
  onClose,
}: {
  readonly formId: string;
  readonly label: string;
  readonly pending: boolean;
  readonly ready: boolean;
  readonly onClose: () => void;
}) {
  return (
    <>
      <Button variant="ghost" disabled={pending} onClick={onClose}>
        Cancel
      </Button>
      <Button variant="default" type="submit" form={formId} loading={pending} disabled={!ready}>
        {label}
      </Button>
    </>
  );
}

function CreatePersonDialog({ onClose }: { readonly onClose: () => void }) {
  const formId = useId();
  const create = useCreatePerson();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const name = username.trim();
  const nameProblem = usernameProblem(name);
  const ready = USERNAME.test(name) && password.length >= MIN_PASSWORD;
  return (
    <Dialog
      open
      onClose={onClose}
      title="Add person"
      description="Set an initial password for this account, or send an invite so they can choose their own."
      dismissible={!create.isPending}
      footer={
        <DialogFooter
          formId={formId}
          label="Add person"
          pending={create.isPending}
          ready={ready}
          onClose={onClose}
        />
      }
    >
      <form
        id={formId}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          create.mutate({ username: name, password }, { onSuccess: onClose });
        }}
      >
        <Field
          label="Username"
          hint="2 to 32 lowercase letters, numbers, dots, hyphens, or underscores. Must start with a letter or number."
          error={nameProblem}
        >
          {(id, hint) => (
            <Input
              id={id}
              data-autofocus
              autoComplete="off"
              aria-describedby={hint}
              aria-invalid={nameProblem !== null || undefined}
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
          )}
        </Field>
        <PasswordField label="Initial password" value={password} onChange={setPassword} />
        <ProblemBanner error={create.error} />
      </form>
    </Dialog>
  );
}

function ResetPasswordDialog({ person, onClose }: AskProps) {
  const formId = useId();
  const reset = useResetPassword();
  const [password, setPassword] = useState("");
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Reset ${person.username}'s password`}
      description="Signs them out of all active sessions. Their agent tokens will continue working."
      dismissible={!reset.isPending}
      footer={
        <DialogFooter
          formId={formId}
          label="Reset password"
          pending={reset.isPending}
          ready={password.length >= MIN_PASSWORD}
          onClose={onClose}
        />
      }
    >
      <form
        id={formId}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          reset.mutate({ person: person.id, password }, { onSuccess: onClose });
        }}
      >
        <PasswordField label="New password" value={password} onChange={setPassword} />
        <ProblemBanner error={reset.error} />
      </form>
    </Dialog>
  );
}

function DisableDialog({ person, onClose }: AskProps) {
  const update = useUpdatePerson();
  return (
    <ConfirmDialog
      title={`Disable ${person.username}?`}
      confirmLabel="Disable"
      pending={update.isPending}
      error={update.error}
      onClose={onClose}
      onConfirm={() =>
        update.mutate({ person: person.id, update: { disabled: true } }, { onSuccess: onClose })
      }
    >
      They will no longer be able to sign in, and all active sessions and agent tokens will be
      revoked. Their account and organisation memberships remain intact if you re-enable them later.
    </ConfirmDialog>
  );
}

const NO_ROLE = "";

const useNodeRoles = () => useQuery(rolesQuery("node")).data?.roles;

/** Grants, changes or removes the one role a person holds on the node. */
function NodeRoleDialog({ person, me, onClose }: AskProps) {
  const roles: ReadonlyArray<Pick<Schemas["Role"], "id" | "name">> =
    useNodeRoles() ?? NODE_BUILT_IN_ROLES;
  const held = person.nodeMembership;
  const [roleId, setRoleId] = useState(held?.roleId ?? NO_ROLE);
  const grant = useGrantMembership();
  const change = useUpdateMembership();
  const remove = useRemoveMembership();
  const pending = grant.isPending || change.isPending || remove.isPending;
  const error = grant.error ?? change.error ?? remove.error;
  const self = person.id === me;
  const summary = roleId === NO_ROLE ? null : roleSummaryOf(roleId);
  const save = () => {
    const done = { onSuccess: onClose };
    if (held === null) {
      grant.mutate({ personId: person.id, scope: "node", roleId }, done);
    } else if (roleId === NO_ROLE) {
      remove.mutate(held.id, done);
    } else {
      change.mutate({ membership: held.id, update: { roleId } }, done);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={`${person.username}'s node role`}
      description="A node role applies to the whole node: every organisation, and the node itself."
      dismissible={!pending}
      footer={
        <>
          <Button variant="ghost" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="default"
            loading={pending}
            disabled={roleId === (held?.roleId ?? NO_ROLE)}
            onClick={save}
          >
            Save
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        <Field
          label="Node role"
          hint={
            summary ??
            (self && held !== null
              ? "Without a node role you lose access to this page."
              : "Only what their organisations give them.")
          }
        >
          {(id, hint) => (
            <Select
              id={id}
              aria-describedby={hint}
              value={roleId}
              options={[
                { value: NO_ROLE, label: "No node role" },
                ...roleOptions(roles, NODE_HOME),
              ]}
              onValueChange={setRoleId}
            />
          )}
        </Field>
        <ProblemBanner error={error} />
      </div>
    </Dialog>
  );
}

function RevokeDialog({ person, onClose }: AskProps) {
  const revoke = useRevokePersonSessions();
  return (
    <ConfirmDialog
      title={`Sign ${person.username} out everywhere?`}
      confirmLabel="Sign out"
      pending={revoke.isPending}
      error={revoke.error}
      onClose={onClose}
      onConfirm={() => revoke.mutate(person.id, { onSuccess: onClose })}
    >
      Their active {person.activeSessionCount === 1 ? "session" : "sessions"} will be ended
      immediately. They can sign in again with their password.
    </ConfirmDialog>
  );
}

type Asking = "role" | "disable" | "revoke" | "reset";

const DIALOGS: Readonly<Record<Asking, (props: AskProps) => ReactNode>> = {
  role: NodeRoleDialog,
  disable: DisableDialog,
  revoke: RevokeDialog,
  reset: ResetPasswordDialog,
};

function AskDialog({ kind, ...props }: AskProps & { readonly kind: Asking }) {
  const Asked = DIALOGS[kind];
  return <Asked {...props} />;
}

const PEOPLE_SORTS = {
  Person: (person: Person) => person.username,
  Sessions: (person: Person) => person.activeSessionCount,
  Added: (person: Person) => Date.parse(person.createdAt),
};

function PersonName({ person, me }: { readonly person: Person; readonly me: string }) {
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <PersonLabel person={person} me={me} />
      {person.disabled ? <Badge tone="danger">Disabled</Badge> : null}
    </span>
  );
}

function NodeRole({
  person,
  roles,
}: {
  readonly person: Person;
  readonly roles: ReadonlyArray<Schemas["Role"]> | undefined;
}) {
  const grant = person.nodeMembership;
  if (!grant) return <span className="text-muted-foreground">No node role</span>;
  const role = roleOf(roles, grant.roleId);
  if (!role) return <span>Custom role</span>;
  return (
    <Popover>
      <PopoverTrigger className="inline-flex min-h-7 max-w-full items-center gap-1.5 rounded-lg border border-border/60 bg-muted/35 px-2 py-1 text-left text-xs focus-ring hover:bg-muted pointer-coarse:min-h-10">
        <RoleIcon id={grant.roleId} className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 wrap-anywhere">
          <span className="sr-only">View </span>
          {role.name}
          <span className="sr-only"> permissions</span>
        </span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 max-w-(--available-width)">
        <PopoverTitle className="border-b px-3 py-2 wrap-anywhere">
          {role.name} permissions
        </PopoverTitle>
        <div className="min-h-0 overflow-y-auto px-1">
          <RoleHolds permissions={role.permissions} scope="node" />
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** What the viewer may do to people: manage their accounts, sign in as them, and give them access. */
interface Powers {
  readonly manage: boolean;
  readonly impersonate: boolean;
  readonly entrust: boolean;
}

const needs = (permission: "people.manage" | "people.impersonate" | "node.access") =>
  MissingRights.sentence([{ kind: "permission", permission, scope: "node" }]);
const NEEDS_MANAGE = needs("people.manage");
const NEEDS_IMPERSONATE = needs("people.impersonate");
const NEEDS_ENTRUST = needs("node.access");

/** Why `person` cannot be viewed as, or null. */
const notViewable = (person: Person, me: string, powers: Powers) => {
  if (!powers.impersonate) return NEEDS_IMPERSONATE;
  if (person.id === me) return "This is you.";
  return person.disabled ? "This account is disabled." : null;
};

interface RowIntents {
  readonly update: (change: Schemas["PersonUpdate"]) => void;
  readonly ask: (asking: Asking) => void;
  readonly view: () => void;
}

const viewEntry = (person: Person, unable: string | null, view: () => void): MenuEntry => ({
  key: "view",
  label: `View as ${person.username}`,
  icon: "eye",
  group: "view",
  disabled: unable !== null,
  reason: unable,
  onSelect: view,
});

const entriesOf = (
  person: Person,
  me: string,
  powers: Powers,
  { update, ask, view }: RowIntents,
): ReadonlyArray<MenuEntry> => [
  viewEntry(person, notViewable(person, me, powers), view),
  {
    key: "role",
    label: person.nodeMembership === null ? "Give node role" : "Change node role",
    icon: "shield",
    disabled: !powers.entrust,
    reason: powers.entrust ? null : NEEDS_ENTRUST,
    onSelect: () => ask("role"),
  },
  {
    key: "reset",
    label: "Reset password",
    icon: "key",
    disabled: !powers.impersonate,
    reason: powers.impersonate ? null : NEEDS_IMPERSONATE,
    onSelect: () => ask("reset"),
  },
  {
    key: "revoke",
    label: "Sign out everywhere",
    icon: "logout",
    disabled: !powers.manage || person.activeSessionCount === 0,
    reason: powers.manage ? null : NEEDS_MANAGE,
    onSelect: () => ask("revoke"),
  },
  person.disabled
    ? {
        key: "enable",
        label: "Enable",
        icon: "check",
        disabled: !powers.manage,
        reason: powers.manage ? null : NEEDS_MANAGE,
        onSelect: () => update({ disabled: false }),
      }
    : {
        key: "disable",
        label: "Disable",
        icon: "lock",
        danger: true,
        disabled: !powers.manage,
        reason: powers.manage ? null : NEEDS_MANAGE,
        onSelect: () => ask("disable"),
      },
];

function RowActions({
  person,
  busy,
  entries,
}: {
  readonly person: Person;
  readonly busy: boolean;
  readonly entries: ReadonlyArray<MenuEntry>;
}) {
  if (busy) {
    return (
      <Button
        variant="ghost"
        size="icon-sm"
        loading
        aria-label={`Saving changes to ${person.username}`}
      />
    );
  }
  return (
    <Menu
      label={`Actions for ${person.username}`}
      align="end"
      className="pointer-coarse:size-10"
      entries={entries}
    />
  );
}

function PeopleTable({
  people,
  me,
  powers,
  saving,
  onUpdate,
  onAsk,
  onView,
}: {
  readonly people: ReadonlyArray<Person>;
  readonly me: string;
  readonly powers: Powers;
  readonly saving: string | undefined;
  readonly onUpdate: (person: Person, change: Schemas["PersonUpdate"]) => void;
  readonly onAsk: (person: Person, asking: Asking) => void;
  readonly onView: (person: Person) => void;
}) {
  const roles = useNodeRoles();
  const mobile = useIsMobile();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const visible = people.filter((person) => {
    const role =
      person.nodeMembership === null
        ? "No node role"
        : roleNameOf(roles, person.nodeMembership.roleId);
    return [person.username, role, person.disabled ? "disabled" : "active"].some((value) =>
      value.toLowerCase().includes(needle),
    );
  });
  return (
    <>
      {people.length > 5 || query !== "" ? (
        <div className="border-b px-4 py-2">
          <QuickFilter
            label="Filter by name, role or status"
            className="max-w-sm"
            value={query}
            onChange={setQuery}
          />
        </div>
      ) : null}
      <SortedTable
        columns={[
          "Person",
          { label: "Node role", className: "max-md:hidden" },
          { label: "Added", className: "max-lg:hidden" },
          { label: "Sessions", end: true },
          { label: "Actions", hidden: true },
        ]}
        rows={visible}
        className="max-md:[&_td]:px-2 max-md:[&_td:first-child]:pl-4 max-md:[&_th]:px-2 max-md:[&_th:first-child]:pl-4"
        sortBy={PEOPLE_SORTS}
      >
        {(person) => (
          <Tr key={person.id}>
            <Td className="py-2">
              <PersonName person={person} me={me} />
              {mobile && (
                <div className="mt-1 text-xs min-[390px]:pl-9">
                  <NodeRole person={person} roles={roles} />
                </div>
              )}
            </Td>
            <Td className="text-xs max-md:hidden">
              {!mobile && <NodeRole person={person} roles={roles} />}
            </Td>
            <Td className="text-xs whitespace-nowrap text-muted-foreground max-lg:hidden">
              <Time at={person.createdAt} />
            </Td>
            <Td className="text-right text-xs text-muted-foreground tabular-nums">
              {person.activeSessionCount}
            </Td>
            <Td className="text-right">
              <RowActions
                person={person}
                busy={saving === person.id}
                entries={entriesOf(person, me, powers, {
                  update: (change) => onUpdate(person, change),
                  ask: (asking) => onAsk(person, asking),
                  view: () => onView(person),
                })}
              />
            </Td>
          </Tr>
        )}
      </SortedTable>
      {visible.length === 0 ? (
        <p className="p-4 text-sm text-muted-foreground">No matching people.</p>
      ) : null}
    </>
  );
}

function PeopleCard({ me }: { readonly me: string }) {
  const people = useQuery(peopleQuery);
  const update = useUpdatePerson();
  const view = useViewAs();
  const powers = {
    manage: useHoldsOnNode("people.manage"),
    impersonate: useHoldsOnNode("people.impersonate"),
    entrust: useHoldsOnNode("node.access"),
  };
  const [adding, setAdding] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [asking, setAsking] = useState<{ readonly person: Person; readonly kind: Asking } | null>(
    null,
  );
  const open = (next: () => void) => {
    // Resetting one still under way would lose its error.
    if (!update.isPending) update.reset();
    if (!view.isPending) view.reset();
    next();
  };
  return (
    <Card>
      <CardHeader
        title="People"
        count={people.data?.people.length}
        stack={false}
        actions={
          powers.manage ? (
            <>
              {powers.entrust ? (
                <Button size="toolbar" onClick={() => open(() => setInviting(true))}>
                  <Icon name="link" />
                  <span>
                    Invite<span className="max-sm:sr-only"> person</span>
                  </span>
                </Button>
              ) : null}
              <Button size="toolbar" variant="default" onClick={() => open(() => setAdding(true))}>
                <Icon name="plus" />
                <span>
                  Add<span className="max-sm:sr-only"> person</span>
                </span>
              </Button>
            </>
          ) : undefined
        }
      />
      <ProblemBanner error={update.error ?? view.error} className="m-4" />
      <Loaded query={people} className="m-4">
        {({ people: list }) => (
          <PeopleTable
            people={list}
            me={me}
            powers={powers}
            saving={
              update.isPending
                ? update.variables.person
                : view.isPending
                  ? view.variables
                  : undefined
            }
            onUpdate={(person, change) => {
              if (update.isPending) return;
              update.mutate({ person: person.id, update: change });
            }}
            onAsk={(person, kind) => open(() => setAsking({ person, kind }))}
            onView={(person) => open(() => view.mutate(person.id))}
          />
        )}
      </Loaded>
      {adding ? <CreatePersonDialog onClose={() => setAdding(false)} /> : null}
      {inviting ? <InviteDialog home={NODE_HOME} onClose={() => setInviting(false)} /> : null}
      {asking === null ? null : (
        <AskDialog
          kind={asking.kind}
          person={asking.person}
          me={me}
          onClose={() => setAsking(null)}
        />
      )}
    </Card>
  );
}

export function PeopleTab({ me }: { readonly me: string }) {
  return (
    <div className="flex flex-col gap-5">
      <PeopleCard me={me} />
      <InvitesCard home={NODE_HOME} />
    </div>
  );
}
