import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { rolesQuery } from "../api/auth.ts";
import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { invitesQuery, useCreateInvite, useWithdrawInvite } from "../api/orgAdmin.ts";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Field, Select, selected } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Time } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { FormDialog } from "./FormDialog.tsx";
import {
  builtInRolesOf,
  homeScope,
  NODE_VIEWER_ROLE,
  homeTargets,
  NODE_HOME,
  type RoleHome,
  roleNameOf,
} from "./grid.ts";
import { byState, codeOf, inviteLinkOf } from "./members.ts";
import { PlaceAndRole, roleHint, roleOptions, useRoles } from "./RoleFields.tsx";
import { ScopeName } from "./ScopeName.tsx";

type Invite = Schemas["Invite"];
type Role = Schemas["Role"];

const copy = (link: string) =>
  navigator.clipboard.writeText(link).then(
    () => toast("success", "Invite link copied"),
    () => toast("danger", "Could not copy link", "Select the link and copy it manually."),
  );

function InviteLink({ link, onClose }: { readonly link: string; readonly onClose: () => void }) {
  return (
    <Dialog
      open
      onClose={onClose}
      title="Invite link created"
      description="Share this link with the person you want to invite. It is shown only once and expires after use or timeout."
      footer={<Button onClick={onClose}>Done</Button>}
    >
      <div className="flex items-center gap-2 rounded-md border border-border bg-background p-2">
        <code className="min-w-0 flex-1 font-mono text-xs break-all select-all">{link}</code>
        <Button size="sm" onClick={() => void copy(link)}>
          <Icon name="copy" />
          Copy
        </Button>
      </div>
    </Dialog>
  );
}

function InviteForm({
  home,
  fixedScope,
  onMade,
  onClose,
}: {
  readonly home: RoleHome;
  readonly fixedScope?: string;
  readonly onMade: (code: string | null) => void;
  readonly onClose: () => void;
}) {
  const roleGate = useCapability({ action: "role.list", targets: homeTargets(home) });
  const listed = useQuery({ ...rolesQuery(home), enabled: roleGate.allowed }).data?.roles;
  const roles = listed ?? builtInRolesOf(home);
  const create = useCreateInvite(home);
  // A node role is held on the node alone: there is no place to pick.
  const fixed = home === NODE_HOME ? NODE_HOME : fixedScope;
  const [scope, setScope] = useState(fixed ?? homeScope(home));
  const [role, setRole] = useState("");
  // On the node, the least it can give: who gets more is picked on purpose.
  const roleId = role === "" && home === NODE_HOME ? NODE_VIEWER_ROLE : selected(role, roles);
  return (
    <FormDialog
      title={home === NODE_HOME ? "Invite to this node" : "Create invite link"}
      description="Generates a single-use link. Anyone with the link can sign in or create an account to join with this role."
      submitLabel="Create invite link"
      pending={create.isPending}
      ready={roleId !== ""}
      error={create.error}
      onSubmit={() =>
        create.mutate({ scope, roleId }, { onSuccess: (made) => onMade(codeOf(made)) })
      }
      onClose={onClose}
    >
      {fixed === undefined ? (
        <PlaceAndRole
          org={home}
          roles={listed ?? []}
          scope={scope}
          roleId={roleId}
          onScope={setScope}
          onRole={setRole}
        />
      ) : (
        <div className="grid gap-4">
          <Field label="Role" hint={roleHint(roleId)}>
            {(id, hint) => (
              <Select
                id={id}
                aria-describedby={hint}
                value={roleId}
                options={roleOptions(roles, home)}
                onValueChange={setRole}
              />
            )}
          </Field>
          <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span>Scope:</span>
            <span className="text-foreground">
              {fixed === NODE_HOME ? (
                "Node (all organisations)"
              ) : (
                <ScopeName org={home} scope={fixed} />
              )}
            </span>
          </p>
        </div>
      )}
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
  const [code, setCode] = useState<string | null>(null);
  return code === null ? (
    <InviteForm
      home={home}
      {...(fixedScope === undefined ? {} : { fixedScope })}
      onMade={(made) => (made === null ? onClose() : setCode(made))}
      onClose={onClose}
    />
  ) : (
    <InviteLink link={inviteLinkOf(globalThis.location.origin, code)} onClose={onClose} />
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
    <span className="inline-flex gap-1 whitespace-nowrap text-muted-foreground">
      Expires <Time at={invite.expiresAt} />
    </span>
  );
}

function InviteRow({
  home,
  invite,
  roles,
  onWithdraw,
}: {
  readonly home: RoleHome;
  readonly invite: Invite;
  readonly roles: ReadonlyArray<Role> | undefined;
  readonly onWithdraw: () => void;
}) {
  const withdraw = useCapability({ action: "invite.withdraw", targets: { resource: invite.id } });
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
      <div className="min-w-0 flex-1 basis-56">
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
          {roleNameOf(roles, invite.roleId)}
          <span className="text-muted-foreground">on</span>
          <ScopeName org={home} scope={invite.scope} plain />
        </span>
        <span className="inline-flex gap-1 text-xs text-muted-foreground">
          Created <Time at={invite.createdAt} />
        </span>
      </div>
      <InviteState invite={invite} />
      {invite.state === "pending" ? (
        <GatedButton gate={withdraw} size="sm" variant="ghost" onClick={onWithdraw}>
          Withdraw
        </GatedButton>
      ) : null}
    </li>
  );
}

function WithdrawDialog({
  home,
  invite,
  onClose,
}: {
  readonly home: RoleHome;
  readonly invite: Invite;
  readonly onClose: () => void;
}) {
  const withdraw = useWithdrawInvite(home);
  return (
    <ConfirmDialog
      title="Withdraw invite?"
      confirmLabel="Withdraw"
      pending={withdraw.isPending}
      error={withdraw.error}
      onClose={onClose}
      onConfirm={() => withdraw.mutate(invite.id, { onSuccess: onClose })}
    >
      This link will stop working immediately. Anyone who already accepted it will keep their
      membership.
    </ConfirmDialog>
  );
}

export function InvitesCard({ home }: { readonly home: RoleHome }) {
  const gate = useCapability({ action: "invite.list", targets: homeTargets(home) });
  const invites = useQuery({ ...invitesQuery(home), enabled: gate.allowed });
  const roles = useRoles(home);
  const [withdrawing, setWithdrawing] = useState<Invite | null>(null);
  if (gate.state === "denied") return null;
  return (
    <Card>
      <CardHeader
        title="Invite links"
        count={invites.data?.invites.length}
        description={
          <span className="inline-flex items-center gap-1">
            Single-use links for inviting new members.
            <Tooltip content="Invite links are only displayed when created. The node stores only a hash of each code.">
              <Icon name="info" className="size-3.5" />
            </Tooltip>
          </span>
        }
      />
      <Loaded query={invites} className="m-4">
        {({ invites: list }) =>
          list.length === 0 ? (
            <EmptyState icon="link" title="No invite links">
              Create an invite link from the {home === NODE_HOME ? "People" : "Members"} section
              above.
            </EmptyState>
          ) : (
            <ul aria-label="Invite links" className="divide-y divide-border/60 text-sm">
              {list.toSorted(byState).map((invite) => (
                <InviteRow
                  key={invite.id}
                  home={home}
                  invite={invite}
                  roles={roles}
                  onWithdraw={() => setWithdrawing(invite)}
                />
              ))}
            </ul>
          )
        }
      </Loaded>
      {withdrawing === null ? null : (
        <WithdrawDialog home={home} invite={withdrawing} onClose={() => setWithdrawing(null)} />
      )}
    </Card>
  );
}
