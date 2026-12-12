import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { membershipsQuery, useGrantMembership } from "../api/orgAdmin.ts";
import { peopleQuery } from "../api/people.ts";
import { answered, remoteOf } from "../api/remote.ts";
import { holdsOnNode } from "../navigation/me.ts";
import { navigate, paths } from "../navigation/router.ts";
import { Card, CardHeader } from "../ui/Card.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Field, Select, selected } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { FormDialog } from "./FormDialog.tsx";
import { viewerRoleOf } from "./grid.ts";
import { InviteDialog, InvitesCard } from "./Invites.tsx";
import { MemberRow, RemoveMemberDialog } from "./MemberRow.tsx";
import { byPlace, countOf, holdersOf } from "./members.ts";
import { PlaceAndRole, roleOptions, useRoles } from "./RoleFields.tsx";

type Membership = Schemas["Membership"];
type Role = Schemas["Role"];

function AddMemberDialog({ org, onClose }: { readonly org: string; readonly onClose: () => void }) {
  const people = remoteOf(useQuery(peopleQuery), (data) =>
    data.people.filter((each) => !each.disabled),
  );
  const roles = useRoles(org) ?? [];
  const grant = useGrantMembership();
  const [person, setPerson] = useState("");
  const [scope, setScope] = useState(`org:${org}`);
  const [role, setRole] = useState("");
  const active = answered(people) ? people.data : [];
  const personId = selected(person, active);
  const roleId = role || viewerRoleOf(org);
  return (
    <FormDialog
      title="Add member"
      description="Assign a role directly to an existing account on this node without sending an invite."
      submitLabel="Add member"
      pending={grant.isPending}
      ready={personId !== "" && roles.some((item) => item.id === roleId)}
      error={grant.error}
      onSubmit={() => grant.mutate({ personId, scope, roleId }, { onSuccess: onClose })}
      onClose={onClose}
    >
      {people.state === "failed" ? (
        <ProblemBanner
          title="Could not load the people on this node"
          error={people.error}
          onRetry={people.retry}
        />
      ) : (
        <Field label="Person">
          {(id) => (
            <Select
              id={id}
              value={personId}
              options={active.map((each) => ({ value: each.id, label: each.username }))}
              onValueChange={setPerson}
            />
          )}
        </Field>
      )}
      <PlaceAndRole
        org={org}
        roles={roles}
        scope={scope}
        roleId={roleId}
        onScope={setScope}
        onRole={setRole}
      />
    </FormDialog>
  );
}

const ALL_ROLES = "all";

const NO_MEMBERSHIPS: ReadonlyArray<Membership> = [];

function RoleFilter({
  org,
  roles,
  role,
}: {
  readonly org: string;
  readonly roles: ReadonlyArray<Role>;
  readonly role: string | null;
}) {
  return (
    <Select
      aria-label="Filter by role"
      className="w-full sm:w-40"
      value={role ?? ALL_ROLES}
      options={[{ value: ALL_ROLES, label: "All roles" }, ...roleOptions(roles)]}
      onValueChange={(picked) => {
        const next = picked === ALL_ROLES ? null : picked;
        navigate(paths.org(org, "members", next), { replace: true });
      }}
    />
  );
}

function MembersActions({
  org,
  me,
  roles,
  role,
  onOpen,
}: {
  readonly org: string;
  readonly me: Schemas["Me"];
  readonly roles: ReadonlyArray<Role> | undefined;
  readonly role: string | null;
  readonly onOpen: (dialog: "invite" | "add") => void;
}) {
  const scope = `org:${org}`;
  const invite = useCapability({ action: "invite.create", targets: { scope } });
  const grant = useCapability({ action: "member.grant", targets: { scope } });
  return (
    <>
      {roles === undefined ? null : <RoleFilter org={org} roles={roles} role={role} />}
      {holdsOnNode(me, "access", "read") ? (
        <GatedButton gate={grant} size="sm" onClick={() => onOpen("add")}>
          <Icon name="user" />
          Add member
        </GatedButton>
      ) : null}
      <GatedButton gate={invite} size="sm" variant="default" onClick={() => onOpen("invite")}>
        <Icon name="plus" />
        Invite
      </GatedButton>
    </>
  );
}

function MembersTable({
  org,
  rows,
  roles,
  role,
  me,
  onRemove,
}: {
  readonly org: string;
  readonly rows: ReadonlyArray<Membership>;
  readonly roles: ReadonlyArray<Role> | undefined;
  readonly role: string | null;
  readonly me: string;
  readonly onRemove: (membership: Membership) => void;
}) {
  if (rows.length === 0) {
    return (
      <EmptyState
        icon="user"
        title={role === null ? "No members yet" : "No members with this role"}
      />
    );
  }
  return (
    <>
      <div
        aria-hidden
        className="hidden h-9 grid-cols-member items-center gap-x-3 border-b px-4 text-xs font-medium text-muted-foreground md:grid"
      >
        <span>Member</span>
        <span>Role</span>
        <span>Scope</span>
        <span>Joined</span>
      </div>
      <ul aria-label="Members" className="divide-y divide-border/60 text-sm">
        {rows.toSorted(byPlace).map((membership) => (
          <MemberRow
            key={membership.id}
            org={org}
            membership={membership}
            roles={roles}
            me={me}
            onRemove={() => onRemove(membership)}
          />
        ))}
      </ul>
    </>
  );
}

function MembersCard({
  org,
  me,
  role,
}: {
  readonly org: string;
  readonly me: Schemas["Me"];
  readonly role: string | null;
}) {
  const memberships = useQuery(membershipsQuery(`org:${org}`));
  const roles = useRoles(org);
  const rows = holdersOf(memberships.data?.memberships ?? NO_MEMBERSHIPS, role);
  const [dialog, setDialog] = useState<"invite" | "add" | null>(null);
  const [removing, setRemoving] = useState<Membership | null>(null);
  return (
    <Card>
      <CardHeader
        title="Members"
        count={countOf(memberships.data, rows.length)}
        stack
        actions={<MembersActions org={org} me={me} roles={roles} role={role} onOpen={setDialog} />}
      />
      <Loaded query={memberships} className="m-4">
        {() => (
          <MembersTable
            org={org}
            rows={rows}
            roles={roles}
            role={role}
            me={me.person.id}
            onRemove={setRemoving}
          />
        )}
      </Loaded>
      {dialog === "invite" ? <InviteDialog home={org} onClose={() => setDialog(null)} /> : null}
      {dialog === "add" ? <AddMemberDialog org={org} onClose={() => setDialog(null)} /> : null}
      {removing === null ? null : (
        <RemoveMemberDialog
          org={org}
          membership={removing}
          me={me.person.id}
          onClose={() => setRemoving(null)}
        />
      )}
    </Card>
  );
}

export function MembersTab({
  org,
  me,
  role,
}: {
  readonly org: string;
  readonly me: Schemas["Me"];
  readonly role: string | null;
}) {
  return (
    <div className="flex flex-col gap-5">
      <MembersCard org={org} me={me} role={role} />
      <InvitesCard home={org} />
    </div>
  );
}
