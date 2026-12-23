import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useRemoveMembership, useUpdateMembership } from "../api/orgAdmin.ts";
import { Callout } from "../ui/Callout.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Menu } from "../ui/Menu.tsx";
import { FormDialog } from "./FormDialog.tsx";
import type { Grant } from "./nearest.ts";
import { PlaceAndRole, useAssignable, useGrantable } from "./RoleFields.tsx";
import { ScopeName } from "./ScopeName.tsx";

type Membership = Schemas["Membership"];
type Role = Pick<Schemas["Role"], "id" | "name">;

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
  const grantable =
    useGrantable(
      roles,
      (role) => ({ action: "member.update", targets: { resource: membership.id, role, scope } }),
      roleId,
    ) ?? roles;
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
        grantable.some((role) => role.id === roleId)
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
        roles={grantable}
        scope={scope}
        roleId={roleId}
        onScope={setScope}
        onRole={setRole}
      />
      {moved ? (
        <Callout inline tone="warning">
          Access changed. Close and reopen to review the latest role.
        </Callout>
      ) : null}
    </FormDialog>
  );
}

function RemoveMemberDialog({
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

/**
 * What may be done to one grant, for whoever may: change its role or move it, or remove it. A role
 * on the node is changed where the node's people are. Nothing shows to whoever may do neither.
 */
export function GrantMenu({
  grant,
  named,
  me,
}: {
  readonly grant: Grant;
  /** The roles the list of members named. */
  readonly named: ReadonlyArray<Schemas["MembershipRole"]>;
  readonly me: string | undefined;
}) {
  const { membership, place } = grant;
  const org = place.kind === "node" ? "" : place.org;
  const [open, setOpen] = useState<"edit" | "remove" | null>(null);
  const targets = { resource: membership.id };
  const remove = useCapability({ action: "member.remove", targets });
  const edit = useCapability({ action: "member.update", targets });
  const roles = useAssignable(org, named);
  if (!remove.allowed && !edit.allowed) return null;
  const movable = org !== "";
  return (
    <>
      <Menu
        label={`Manage ${membership.person.username}'s access here`}
        align="end"
        className="touch-target shrink-0 ends-row"
        entries={[
          {
            key: "edit",
            label: "Edit access…",
            icon: "edit",
            disabled: !edit.allowed || !movable || roles === undefined,
            reason: movable
              ? edit.reason
              : "A role on the node changes with Change node role, in this person's actions.",
            onSelect: () => setOpen("edit"),
          },
          {
            key: "remove",
            label: "Remove access…",
            icon: "trash",
            disabled: !remove.allowed,
            reason: remove.reason,
            danger: true,
            onSelect: () => setOpen("remove"),
          },
        ]}
      />
      {open === "edit" && roles !== undefined ? (
        <EditAccess membership={membership} org={org} roles={roles} onClose={() => setOpen(null)} />
      ) : null}
      {open === "remove" ? (
        <RemoveMemberDialog
          org={org}
          membership={membership}
          me={me ?? ""}
          onClose={() => setOpen(null)}
        />
      ) : null}
    </>
  );
}
