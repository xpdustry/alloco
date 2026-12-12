import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useRemoveMembership, useUpdateMembership } from "../api/orgAdmin.ts";
import { Badge } from "../ui/Badge.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Select } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Avatar, AvatarFallback } from "../ui/shadcn/avatar.tsx";
import { Time } from "../ui/Time.tsx";
import { roleNameOf } from "./grid.ts";
import { roleOptions } from "./RoleFields.tsx";
import { ScopeName, useScopeOptions } from "./ScopeName.tsx";

type Membership = Schemas["Membership"];
type Role = Schemas["Role"];

function RoleCell({
  membership,
  roles,
}: {
  readonly membership: Membership;
  readonly roles: ReadonlyArray<Role> | undefined;
}) {
  const gate = useCapability({ action: "member.update", targets: { resource: membership.id } });
  const update = useUpdateMembership();
  const name = roleNameOf(roles, membership.roleId);
  if (!gate.allowed || roles === undefined) return <Badge tone="outline">{name}</Badge>;
  return (
    <Select
      aria-label={`Role for ${membership.person.username}`}
      className="w-40 md:w-full"
      value={membership.roleId}
      disabled={update.isPending}
      options={roleOptions(roles)}
      onValueChange={(roleId) => update.mutate({ membership: membership.id, update: { roleId } })}
    />
  );
}

function PlaceCell({ org, membership }: { readonly org: string; readonly membership: Membership }) {
  const gate = useCapability({ action: "member.update", targets: { resource: membership.id } });
  const update = useUpdateMembership();
  const scopes = useScopeOptions(org);
  if (!gate.allowed) {
    return <ScopeName org={org} scope={membership.scope} />;
  }
  return (
    <Select
      aria-label={`Scope for ${membership.person.username}`}
      className="w-56 max-w-full md:w-full"
      value={membership.scope}
      disabled={update.isPending}
      options={scopes}
      onValueChange={(scope) => update.mutate({ membership: membership.id, update: { scope } })}
    />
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

export function MemberRow({
  org,
  membership,
  roles,
  me,
  onRemove,
}: {
  readonly org: string;
  readonly membership: Membership;
  readonly roles: ReadonlyArray<Role> | undefined;
  readonly me: string;
  readonly onRemove: () => void;
}) {
  const remove = useCapability({ action: "member.remove", targets: { resource: membership.id } });
  return (
    <li className="grid grid-cols-volume-phone items-center gap-x-3 gap-y-2 px-4 py-2.5 transition-colors hover:bg-accent/40 md:grid-cols-member">
      <PersonLabel person={membership.person} me={me} />
      <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-2 md:col-span-1 md:contents">
        <RoleCell membership={membership} roles={roles} />
        <PlaceCell org={org} membership={membership} />
        <span className="hidden text-xs whitespace-nowrap text-muted-foreground md:block">
          <Time at={membership.createdAt} />
        </span>
      </div>
      <GatedButton
        gate={remove}
        size="icon-sm"
        variant="ghost"
        className="col-start-2 row-start-1 text-muted-foreground hover:text-destructive md:col-start-auto md:row-start-auto"
        aria-label={`Remove ${membership.person.username}`}
        onClick={onRemove}
      >
        <Icon name="trash" />
      </GatedButton>
    </li>
  );
}
