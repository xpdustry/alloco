import { MissingRights } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { Fragment, useId, useState, type ReactNode } from "react";

import { rolesQuery } from "../api/auth.ts";
import type { Schemas } from "../api/client.ts";
import {
  membershipsQuery,
  useGrantMembership,
  useRemoveMembership,
  useUpdateMembership,
} from "../api/orgAdmin.ts";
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
import { useShell } from "../navigation/shell.ts";
import { FoldSection } from "../org/FoldSection.tsx";
import { InviteDialog, InvitesCard } from "../org/Invites.tsx";
import { NODE, namesOf, peopleAt } from "../org/nearest.ts";
import { PersonAccess } from "../org/PersonAccess.tsx";
import { RoleHolds, RoleIcon } from "../org/RoleAccess.tsx";
import { roleOptions } from "../org/RoleFields.tsx";
import { NODE_BUILT_IN_ROLES, NODE_HOME, roleNameOf, roleOf, roleSummaryOf } from "../org/roles.ts";
import { useFolds } from "../org/useFolds.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import type { Shown } from "../ui/count.ts";
import { ListCount } from "../ui/Count.tsx";
import { SortedTable, TableDetail, Td, Tr } from "../ui/DataTable.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { DialogCancel } from "../ui/DialogCancel.tsx";
import { Field, Input, Select } from "../ui/Field.tsx";
import { flipIn } from "../ui/flipIn.ts";
import { Frozen } from "../ui/FormSurface.tsx";
import { Group } from "../ui/Group.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Avatar, AvatarFallback } from "../ui/shadcn/avatar.tsx";
import { Popover, PopoverTrigger, PopoverContent, PopoverTitle } from "../ui/shadcn/popover.tsx";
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
      <DialogCancel disabled={pending} onClick={onClose} />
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
        <Frozen pending={create.isPending}>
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
        </Frozen>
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
        <Frozen pending={reset.isPending}>
          <PasswordField label="New password" value={password} onChange={setPassword} />
        </Frozen>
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

const useNodeRoles = () => useQuery(rolesQuery(NODE_HOME)).data?.roles;

/** What no node role leaves someone with; a role of the node's own has no line to say of it. */
const without = (leaves: boolean) =>
  leaves
    ? "Without a node role you lose access to this page."
    : "Only what their organisations give them.";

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
  const hint = roleId === NO_ROLE ? without(self && held !== null) : roleSummaryOf(roleId);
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
          <DialogCancel disabled={pending} onClick={onClose} />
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
        <Field label="Node role" hint={hint ?? undefined}>
          {(id, described) => (
            <Select
              id={id}
              aria-describedby={described}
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

function PersonLabel({
  person,
  me,
}: {
  readonly person: Schemas["Membership"]["person"];
  readonly me: string | undefined;
}) {
  return (
    <span className="flex min-w-0 items-center gap-3 @xs:@max-sm:gap-1.5">
      <Avatar size="sm">
        <AvatarFallback className="text-2xs">
          {person.username.slice(0, 2).toUpperCase()}
        </AvatarFallback>
      </Avatar>
      <span className="min-w-0 font-medium wrap-anywhere">{person.username}</span>
      {person.id === me ? <Badge tone="outline">You</Badge> : null}
    </span>
  );
}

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
      <PopoverTrigger className="touch-target inline-flex min-h-7 max-w-full items-center gap-1.5 rounded-lg border border-border/60 bg-muted/35 px-2 py-1 text-left text-xs focus-ring hover:bg-muted">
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
          <RoleHolds role={role} scope={NODE_HOME} />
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
        className="ends-row"
        aria-label={`Saving changes to ${person.username}`}
      />
    );
  }
  // Nothing in it for whoever may do nothing to anyone here.
  if (entries.every((entry) => entry.disabled === true)) return null;
  return (
    <Menu
      label={`Actions for ${person.username}`}
      align="end"
      className="ends-row"
      entries={entries}
    />
  );
}

/**
 * Where someone was added across the node, each grant with what may be done to it, and what they
 * hold on the node itself: the same view an organisation's members open onto.
 */
function WhereAdded({ person, me }: { readonly person: string; readonly me: string }) {
  const memberships = useQuery(membershipsQuery(NODE_HOME));
  return (
    <Loaded query={memberships} className="m-0">
      {(list) => {
        const found = peopleAt(list, NODE).find((each) => each.person.id === person);
        return found === undefined ? (
          <p className="py-1 text-xs text-muted-foreground">Not added anywhere yet.</p>
        ) : (
          <PersonAccess
            person={found}
            target={NODE}
            here={NODE_HOME}
            names={namesOf(list)}
            named={list.roles}
            me={me}
            className="m-0"
          />
        );
      }}
    </Loaded>
  );
}

/** A person's name, opening onto where they were added. */
function WhereToggle({
  person,
  me,
  open,
  onToggle,
}: {
  readonly person: Person;
  readonly me: string;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  return (
    // oxlint-disable-next-line alloco/panel-surface -- what it opens is a table row of its own, which a disclosure's root cannot wrap with this one.
    <button
      type="button"
      aria-expanded={open}
      aria-label={`Where ${person.username} was added`}
      className="touch-target -mx-1 flex max-w-full items-center gap-1 rounded-md px-1 text-left focus-ring hover:bg-muted/60 pointer-coarse:min-h-11"
      onClick={onToggle}
    >
      <PersonName person={person} me={me} />
      <ChevronRight
        aria-hidden
        className={cn(
          "size-4 shrink-0 text-muted-foreground motion-safe:transition-transform",
          open && "rotate-90",
        )}
      />
    </button>
  );
}

/** Whether `needle` is in someone's name, node role or status: a role only for who holds one. */
const matchesPerson = (
  person: Person,
  roles: ReturnType<typeof useNodeRoles>,
  needle: string,
): boolean =>
  [
    person.username,
    person.nodeMembership === null ? "" : roleNameOf(roles, person.nodeMembership.roleId),
    person.disabled ? "disabled" : "active",
  ].some((value) => value.toLowerCase().includes(needle));

interface PeopleProps {
  readonly people: ReadonlyArray<Person>;
  readonly roles: ReturnType<typeof useNodeRoles>;
  readonly me: string;
  readonly powers: Powers;
  readonly saving: string | undefined;
  readonly onUpdate: (person: Person, change: Schemas["PersonUpdate"]) => void;
  readonly onAsk: (person: Person, asking: Asking) => void;
  readonly onView: (person: Person) => void;
}

/** Who holds a role on the node, then every other account: each its heading, and whose it is. */
const SECTIONS = [
  { id: "node", label: "Node access", has: (person: Person) => person.nodeMembership !== null },
  {
    id: "others",
    label: "Other accounts",
    has: (person: Person) => person.nodeMembership === null,
  },
] as const;

/**
 * The people of the node in two sections, those with a role on it first. At rest only the first
 * with anyone in it is open; a filter searches both, opens all it finds, and leaves out the rest.
 */
function PeopleSections({
  people,
  roles,
  query,
  ...props
}: PeopleProps & {
  readonly roles: ReturnType<typeof useNodeRoles>;
  readonly query: string;
}) {
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const needle = query.trim().toLowerCase();
  const filtering = needle !== "";
  const folds = useFolds(filtering ? needle : null);
  const sections = SECTIONS.map(({ id, label, has }) => {
    const all = people.filter(has);
    const kept = all.filter((person) => matchesPerson(person, roles, needle));
    return { id, label, total: all.length, kept };
  });
  const first = sections.find((section) => section.total > 0)?.id;
  const shown = sections.filter((section) => section.kept.length > 0);
  return (
    <>
      {shown.map(({ id, label, total, kept }) => (
        <div key={id} className="border-b last:border-b-0">
          <FoldSection
            id={`section:${id}`}
            label={label}
            kept={kept.length}
            total={total}
            filtering={filtering}
            open={folds.isOpen(id, id === first)}
            onFold={() => folds.fold(id)}
            className="px-1.5 py-1"
          >
            <PeopleTable
              people={kept}
              roles={roles}
              opened={opened}
              onOpen={(person) => setOpened(flipIn(opened, person))}
              {...props}
            />
          </FoldSection>
        </div>
      ))}
      {shown.length === 0 ? (
        <p className="p-4 text-sm text-muted-foreground">No matching people.</p>
      ) : null}
    </>
  );
}

function PeopleTable({
  people,
  roles,
  opened,
  me,
  powers,
  saving,
  onOpen,
  onUpdate,
  onAsk,
  onView,
}: PeopleProps & {
  readonly roles: ReturnType<typeof useNodeRoles>;
  /** Who is open onto where they were added. */
  readonly opened: ReadonlySet<string>;
  readonly onOpen: (person: string) => void;
}) {
  const mobile = useShell() === "phone";
  return (
    <SortedTable
      // Widths of their own, so the columns of both sections line up.
      columns={[
        "Person",
        { label: "Node role", className: "w-1/4 phone:hidden" },
        { label: "Added", className: "w-1/6 max-lg:hidden" },
        { label: "Sessions", end: true, className: "w-28" },
        { label: "Actions", hidden: true, className: "w-16" },
      ]}
      rows={people}
      // The fold clips its rows, so a heading sticks to the fold and not under the screen's header.
      className="phone:[&_td]:pl-2 phone:[&_td:first-child]:pl-4 phone:[&_td:not(:last-child)]:pr-2 [&_th]:top-0 phone:[&_th]:pl-2 phone:[&_th:first-child]:pl-4 phone:[&_th:not(:last-child)]:pr-2"
      sortBy={PEOPLE_SORTS}
    >
      {(person) => (
        <Fragment key={person.id}>
          <Tr>
            <Td className="py-2">
              <WhereToggle
                person={person}
                me={me}
                open={opened.has(person.id)}
                onToggle={() => onOpen(person.id)}
              />
              {mobile && (
                <div className="mt-2 pl-7.5 text-xs">
                  <NodeRole person={person} roles={roles} />
                </div>
              )}
            </Td>
            <Td className="text-xs phone:hidden">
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
          {opened.has(person.id) ? (
            <TableDetail columns={5} className="pt-0 pb-3">
              <WhereAdded person={person.id} me={me} />
            </TableDetail>
          ) : null}
        </Fragment>
      )}
    </SortedTable>
  );
}

/** Who the list shows: a filter once it is long enough to need one, and how many. */
function PeopleTools({
  query,
  onQuery,
  ...count
}: Shown & { readonly query: string; readonly onQuery: (query: string) => void }) {
  const words = { one: "person", many: "people" };
  if (Number(count.total) <= 5 && query === "") return <ListCount {...count} {...words} />;
  return (
    <>
      <QuickFilter
        label="Filter by name, role or status"
        placeholder="Name, role or status"
        value={query}
        onChange={onQuery}
      />
      <ListCount {...count} {...words} className="ml-1 @max-md/group:sr-only" />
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
  const roles = useNodeRoles();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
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
    <Group
      label="People"
      toolbar={
        people.data === undefined ? undefined : (
          <PeopleTools
            shown={people.data.people.filter((each) => matchesPerson(each, roles, needle)).length}
            total={people.data.people.length}
            query={query}
            onQuery={setQuery}
          />
        )
      }
      actions={
        powers.manage || powers.entrust ? (
          <>
            {/* Inviting on the node hands out a node role: it takes giving access to the node. */}
            {powers.entrust ? (
              <Button onClick={() => open(() => setInviting(true))}>
                <Icon name="link" />
                <span>
                  Invite<span className="max-sm:sr-only"> person</span>
                </span>
              </Button>
            ) : null}
            {powers.manage ? (
              <Button variant="default" onClick={() => open(() => setAdding(true))}>
                <Icon name="plus" />
                <span>
                  Add<span className="max-sm:sr-only"> person</span>
                </span>
              </Button>
            ) : null}
          </>
        ) : undefined
      }
    >
      <ProblemBanner error={update.error ?? view.error} className="m-4" />
      <Loaded query={people} className="m-4">
        {({ people: list }) => (
          <PeopleSections
            people={list}
            roles={roles}
            query={query}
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
    </Group>
  );
}

export function PeopleTab({ me }: { readonly me: string }) {
  return (
    <>
      <PeopleCard me={me} />
      <InvitesCard home={NODE_HOME} />
    </>
  );
}
