import { useQuery } from "@tanstack/react-query";
import { useId, useState, type ReactNode } from "react";

import type { Schemas } from "../api/client.ts";
import {
  peopleQuery,
  useCreatePerson,
  useResetPassword,
  useRevokePersonSessions,
  useUpdatePerson,
} from "../api/people.ts";
import { PasswordInput } from "../auth/PasswordInput.tsx";
import { MIN_PASSWORD } from "../auth/setup.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { SortedTable, Td, Tr } from "../ui/DataTable.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Checkbox, Field, Input } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Time } from "../ui/Time.tsx";

type Person = Schemas["Person"];

interface AskProps {
  readonly person: Person;
  readonly me: string;
  readonly onClose: () => void;
}

const USERNAME = /^[a-z0-9][a-z0-9._-]{1,31}$/u;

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
  const [nodeAdmin, setNodeAdmin] = useState(false);
  const name = username.trim();
  const badName = name !== "" && !USERNAME.test(name);
  const ready = USERNAME.test(name) && password.length >= MIN_PASSWORD;
  return (
    <Dialog
      open
      onClose={onClose}
      title="Add person"
      description="Creates an account with this username and password. They can join organisations via invite links."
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
          create.mutate({ username: name, password, nodeAdmin }, { onSuccess: onClose });
        }}
      >
        <Field
          label="Username"
          hint="2 to 32 lowercase letters, numbers, dots, hyphens, or underscores. Must start with a letter or number."
          error={badName ? "Enter a valid username." : null}
        >
          {(id, hint) => (
            <Input
              id={id}
              autoFocus
              autoComplete="off"
              aria-describedby={hint}
              aria-invalid={badName || undefined}
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
          )}
        </Field>
        <PasswordField label="Initial password" value={password} onChange={setPassword} />
        <Checkbox
          label="Node admin (manages accounts, gateway, and node backups)"
          checked={nodeAdmin}
          onCheckedChange={(checked) => setNodeAdmin(checked)}
        />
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

function DemoteDialog({ person, me, onClose }: AskProps) {
  const update = useUpdatePerson();
  const self = person.id === me;
  return (
    <ConfirmDialog
      title={self ? "Remove your node admin access?" : `Remove ${person.username} as node admin?`}
      confirmLabel="Remove node admin"
      pending={update.isPending}
      error={update.error}
      onClose={onClose}
      onConfirm={() =>
        update.mutate({ person: person.id, update: { nodeAdmin: false } }, { onSuccess: onClose })
      }
    >
      {self
        ? "You will lose access to account management, gateway settings, and node backups, and you will be redirected away from this page. Only another node admin can restore this access."
        : "They will no longer be able to manage accounts, gateway settings, or node backups. Their organisations and memberships will not change."}
    </ConfirmDialog>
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

type Asking = "demote" | "disable" | "revoke" | "reset";

const DIALOGS: Readonly<Record<Asking, (props: AskProps) => ReactNode>> = {
  demote: DemoteDialog,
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
      <span className="font-medium">{person.username}</span>
      {person.id === me ? <Badge tone="outline">You</Badge> : null}
      {person.nodeAdmin ? <Badge tone="info">Node admin</Badge> : null}
      {person.disabled ? <Badge tone="danger">Disabled</Badge> : null}
    </span>
  );
}

const entriesOf = (
  person: Person,
  update: (change: Schemas["PersonUpdate"]) => void,
  ask: (asking: Asking) => void,
): ReadonlyArray<MenuEntry> => [
  person.nodeAdmin
    ? {
        key: "admin",
        label: "Remove node admin",
        icon: "shield",
        danger: true,
        onSelect: () => ask("demote"),
      }
    : {
        key: "admin",
        label: "Make node admin",
        icon: "shield",
        onSelect: () => update({ nodeAdmin: true }),
      },
  { key: "reset", label: "Reset password", icon: "key", onSelect: () => ask("reset") },
  {
    key: "revoke",
    label: "Sign out everywhere",
    icon: "logout",
    disabled: person.activeSessionCount === 0,
    onSelect: () => ask("revoke"),
  },
  person.disabled
    ? { key: "enable", label: "Enable", icon: "check", onSelect: () => update({ disabled: false }) }
    : {
        key: "disable",
        label: "Disable",
        icon: "lock",
        danger: true,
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
  return <Menu label={`Actions for ${person.username}`} align="end" entries={entries} />;
}

function PeopleTable({
  people,
  me,
  saving,
  onUpdate,
  onAsk,
}: {
  readonly people: ReadonlyArray<Person>;
  readonly me: string;
  readonly saving: string | undefined;
  readonly onUpdate: (person: Person, change: Schemas["PersonUpdate"]) => void;
  readonly onAsk: (person: Person, asking: Asking) => void;
}) {
  return (
    <SortedTable
      columns={[
        "Person",
        { label: "Sessions", end: true },
        "Added",
        { label: "Actions", hidden: true },
      ]}
      rows={people}
      sortBy={PEOPLE_SORTS}
    >
      {(person) => (
        <Tr key={person.id}>
          <Td>
            <PersonName person={person} me={me} />
          </Td>
          <Td className="text-right text-xs text-muted-foreground tabular-nums">
            {person.activeSessionCount}
          </Td>
          <Td className="text-xs whitespace-nowrap text-muted-foreground">
            <Time at={person.createdAt} />
          </Td>
          <Td className="text-right">
            <RowActions
              person={person}
              busy={saving === person.id}
              entries={entriesOf(
                person,
                (change) => onUpdate(person, change),
                (asking) => onAsk(person, asking),
              )}
            />
          </Td>
        </Tr>
      )}
    </SortedTable>
  );
}

export function PeopleTab({ me }: { readonly me: string }) {
  const people = useQuery(peopleQuery);
  const update = useUpdatePerson();
  const [adding, setAdding] = useState(false);
  const [asking, setAsking] = useState<{ readonly person: Person; readonly kind: Asking } | null>(
    null,
  );
  const open = (next: () => void) => {
    update.reset();
    next();
  };
  return (
    <Card>
      <CardHeader
        title="People"
        description="All accounts on this node, ordered by creation date."
        actions={
          <Button size="sm" variant="default" onClick={() => open(() => setAdding(true))}>
            <Icon name="plus" />
            Add person
          </Button>
        }
      />
      <ProblemBanner error={update.error} className="m-4" />
      <Loaded query={people} className="m-4">
        {({ people: list }) => (
          <PeopleTable
            people={list}
            me={me}
            saving={update.isPending ? update.variables.person : undefined}
            onUpdate={(person, change) => {
              if (update.isPending) return;
              update.mutate({ person: person.id, update: change });
            }}
            onAsk={(person, kind) => open(() => setAsking({ person, kind }))}
          />
        )}
      </Loaded>
      {adding ? <CreatePersonDialog onClose={() => setAdding(false)} /> : null}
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
