import { useQuery } from "@tanstack/react-query";
import { UserPlus } from "lucide-react";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { membershipsQuery, useGrantMembership } from "../api/orgAdmin.ts";
import { peopleQuery } from "../api/people.ts";
import { answered, remoteOf } from "../api/remote.ts";
import { holdsOnNode } from "../navigation/me.ts";
import { navigate, paths } from "../navigation/router.ts";
import { Card, CardHeader } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Field, Select } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { FormDialog } from "./FormDialog.tsx";
import { viewerRoleOf } from "./grid.ts";
import { InviteDialog, InvitesCard } from "./Invites.tsx";
import { MemberRow, RemoveMemberDialog } from "./MemberRow.tsx";
import { holdersOf, peopleWithAccess, type Holder } from "./members.ts";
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
  const personId = active.some((item) => item.id === person) ? person : "";
  const roleId = role || viewerRoleOf(org);
  const gate = useCapability(
    personId === ""
      ? null
      : { action: "member.grant", targets: { resource: personId, scope, role: roleId } },
  );
  return (
    <FormDialog
      title="Add member"
      description="Assign a role to an existing account. This replaces any role they have on that scope."
      submitLabel="Add member"
      gate={gate}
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
              placeholder="Choose an account"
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
      className="w-36 max-w-full pointer-coarse:min-h-10"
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
  onOpen,
}: {
  readonly org: string;
  readonly me: Schemas["Me"];
  readonly onOpen: (dialog: "invite" | "add") => void;
}) {
  const scope = `org:${org}`;
  const invite = useCapability({ action: "invite.create", targets: { scope } });
  const grant = useCapability({ action: "member.grant", targets: { scope } });
  return (
    <>
      {holdsOnNode(me, "access", "read") ? (
        <GatedButton
          gate={grant}
          className="pointer-coarse:min-h-10"
          size="sm"
          onClick={() => onOpen("add")}
        >
          <UserPlus aria-hidden />
          <span className="sr-only @[340px]:not-sr-only">Add member</span>
        </GatedButton>
      ) : null}
      <GatedButton
        gate={invite}
        className="pointer-coarse:min-h-10"
        size="sm"
        variant="default"
        onClick={() => onOpen("invite")}
      >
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
  filtered,
  me,
  onRemove,
}: {
  readonly org: string;
  readonly rows: ReadonlyArray<Holder>;
  readonly roles: ReadonlyArray<Role> | undefined;
  readonly filtered: boolean;
  readonly me: string;
  readonly onRemove: (membership: Membership) => void;
}) {
  if (rows.length === 0) {
    return <EmptyState icon="user" title={filtered ? "No matching members" : "No members yet"} />;
  }
  return (
    <ul aria-label="Members" className="divide-y divide-border/60 text-sm">
      {rows.map((holder) => (
        <MemberRow
          key={holder.person.id}
          org={org}
          holder={holder}
          roles={roles}
          me={me}
          onRemove={onRemove}
        />
      ))}
    </ul>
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
  const [find, setFind] = useState("");
  const query = find.trim().toLowerCase();
  const all = memberships.data?.memberships ?? NO_MEMBERSHIPS;
  const total = new Set(all.map(({ person }) => person.id)).size;
  const rows = peopleWithAccess(holdersOf(all, role), `org:${org}`).filter(({ person }) =>
    person.username.toLowerCase().includes(query),
  );
  const [dialog, setDialog] = useState<"invite" | "add" | null>(null);
  const [removing, setRemoving] = useState<Membership | null>(null);
  return (
    <Card className="@container">
      <CardHeader
        title="Members"
        count={
          memberships.data
            ? rows.length === total
              ? total
              : `${rows.length} of ${total}`
            : undefined
        }
        actions={
          <>
            {roles && total <= 5 && !find && (
              <div className="hidden @xl:block">
                <RoleFilter org={org} roles={roles} role={role} />
              </div>
            )}
            <MembersActions org={org} me={me} onOpen={setDialog} />
          </>
        }
      />
      <div
        className={cn(
          "flex items-center justify-between gap-2 border-b px-4 py-2",
          total <= 5 && !find && "@xl:hidden",
        )}
      >
        {total > 5 || find ? (
          <QuickFilter
            label="Find a member"
            className="max-w-64 min-w-0 flex-1"
            value={find}
            onChange={setFind}
          />
        ) : (
          <span className="text-xs text-muted-foreground">Filter by role</span>
        )}
        {roles && <RoleFilter org={org} roles={roles} role={role} />}
      </div>
      <Loaded query={memberships} className="m-4">
        {() => (
          <MembersTable
            org={org}
            rows={rows}
            roles={roles}
            filtered={role !== null || query !== ""}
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
    <div className="flex flex-col gap-2 md:gap-5">
      <MembersCard org={org} me={me} role={role} />
      <InvitesCard home={org} />
    </div>
  );
}
