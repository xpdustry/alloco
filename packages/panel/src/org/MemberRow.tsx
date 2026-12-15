import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useRemoveMembership, useUpdateMembership } from "../api/orgAdmin.ts";
import { Badge } from "../ui/Badge.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Menu } from "../ui/Menu.tsx";
import { Avatar, AvatarFallback } from "../ui/shadcn/avatar.tsx";
import { Time } from "../ui/Time.tsx";
import { FormDialog } from "./FormDialog.tsx";
import type { Holder } from "./members.ts";
import { RoleBadge } from "./RoleAccess.tsx";
import { PlaceAndRole } from "./RoleFields.tsx";
import { ScopeName } from "./ScopeName.tsx";

type Membership = Schemas["Membership"];
type Role = Schemas["Role"];

function EditAccess({
  membership,
  org,
  roles,
  onClose,
}: {
  readonly membership: Membership;
  readonly org: string;
  readonly roles: ReadonlyArray<Role>;
  readonly onClose: () => void;
}) {
  const update = useUpdateMembership();
  const [basis] = useState(membership);
  const [roleId, setRole] = useState(basis.roleId);
  const [scope, setScope] = useState(basis.scope);
  const moved = basis.scope !== membership.scope || basis.roleId !== membership.roleId;
  const gate = useCapability({
    action: "member.update",
    targets: { resource: membership.id, role: roleId, scope },
  });
  return (
    <FormDialog
      title={`Edit access for ${membership.person.username}`}
      description="Changing the scope moves this role. Other roles stay in place."
      submitLabel="Save access"
      gate={gate}
      pending={update.isPending}
      error={update.error}
      ready={
        !moved &&
        (scope !== basis.scope || roleId !== basis.roleId) &&
        roles.some((role) => role.id === roleId)
      }
      onSubmit={() =>
        update.mutate(
          { membership: membership.id, update: { scope, roleId } },
          { onSuccess: onClose },
        )
      }
      onClose={onClose}
    >
      <PlaceAndRole
        org={org}
        roles={roles}
        scope={scope}
        roleId={roleId}
        onScope={setScope}
        onRole={setRole}
      />
      {moved ? (
        <p role="alert" className="text-sm text-warning-foreground">
          Access changed. Close and reopen to review the latest role.
        </p>
      ) : null}
    </FormDialog>
  );
}

export function RemoveMemberDialog({
  org,
  membership,
  me,
  onClose,
}: {
  readonly org: string;
  readonly membership: Membership;
  readonly me: string;
  readonly onClose: () => void;
}) {
  const remove = useRemoveMembership();
  const self = membership.person.id === me;
  return (
    <ConfirmDialog
      title={self ? "Remove your access?" : `Remove ${membership.person.username}?`}
      confirmLabel={self ? "Leave" : "Remove"}
      pending={remove.isPending}
      error={remove.error}
      onClose={onClose}
      onConfirm={() => remove.mutate(membership.id, { onSuccess: onClose })}
    >
      <span className="flex flex-wrap items-center gap-1">
        {self ? "You will lose your role on" : "They will lose their role on"}
        <ScopeName org={org} scope={membership.scope} />
      </span>
      {self ? null : (
        <span>Their account will remain active, and you can invite them again later.</span>
      )}
    </ConfirmDialog>
  );
}

export function PersonLabel({
  person,
  me,
}: {
  readonly person: Membership["person"];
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

interface AccessProps {
  readonly org: string;
  readonly roles: ReadonlyArray<Role> | undefined;
  readonly onRemove: (grant: Membership) => void;
}

function Grant({
  org,
  membership,
  roles,
  onRemove,
}: AccessProps & { readonly membership: Membership }) {
  const [editing, setEditing] = useState(false);
  const targets = { resource: membership.id };
  const remove = useCapability({ action: "member.remove", targets });
  const edit = useCapability({ action: "member.update", targets });
  return (
    <div className="flex min-w-0 items-center gap-2 @max-md:pl-9 @md:col-start-2 any-pointer-coarse:min-h-10">
      <div className="min-w-0 flex-1">
        <RoleBadge
          org={org}
          roleId={membership.roleId}
          roles={roles}
          scope={membership.scope}
          direct={false}
        />
      </div>
      <span className="hidden w-24 text-right text-xs text-muted-foreground @xl:block">
        <span className="sr-only">Added </span>
        <Time at={membership.createdAt} />
      </span>
      <Menu
        label={`Manage access for ${membership.person.username}`}
        align="end"
        className="touch-target shrink-0 pointer-coarse:size-10"
        entries={[
          {
            key: "edit",
            label: "Edit access…",
            icon: "edit",
            disabled: !edit.allowed || !roles,
            reason: edit.reason,
            onSelect: () => setEditing(true),
          },
          {
            key: "remove",
            label: "Remove access…",
            icon: "trash",
            disabled: !remove.allowed,
            reason: remove.reason,
            danger: true,
            onSelect: () => onRemove(membership),
          },
        ]}
      />
      {editing && roles ? (
        <EditAccess
          membership={membership}
          org={org}
          roles={roles}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </div>
  );
}

export function MemberRow({
  holder,
  me,
  ...props
}: AccessProps & {
  readonly holder: Holder;
  readonly me: string;
}) {
  return (
    <li className="grid items-center gap-x-3 gap-y-1 px-4 py-2.5 transition-colors focus-within:bg-accent/40 hover:bg-accent/40 @md:grid-cols-access-compact">
      <PersonLabel person={holder.person} me={me} />
      {holder.grants.map((grant) => (
        <Grant key={grant.id} membership={grant} {...props} />
      ))}
    </li>
  );
}
