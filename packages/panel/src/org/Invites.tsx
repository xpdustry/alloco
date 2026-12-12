import { useQuery } from "@tanstack/react-query";
import { Box, ChevronDown, Folder, Link2, Server } from "lucide-react";
import { useState } from "react";

import { rolesQuery } from "../api/auth.ts";
import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import {
  invitesQuery,
  membershipsQuery,
  useCreateInvite,
  useWithdrawInvite,
} from "../api/orgAdmin.ts";
import { peopleQuery } from "../api/people.ts";
import { useHoldsOnNode, useMe } from "../navigation/me.ts";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyableValue, CopyField } from "../ui/CopyButton.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Field, Select } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Time, useNow } from "../ui/Time.tsx";
import { FormDialog } from "./FormDialog.tsx";
import {
  builtInRolesOf,
  homeScope,
  viewerRoleOf,
  roleSummaryOf,
  homeTargets,
  NODE_HOME,
  type RoleHome,
  roleNameOf,
} from "./grid.ts";
import { visibleInvites, inviteLinkOf } from "./members.ts";
import { RoleDetails, RoleIcon } from "./RoleAccess.tsx";
import { PlaceAndRole, roleOptions } from "./RoleFields.tsx";
import { ScopeName } from "./ScopeName.tsx";

type Invite = Schemas["Invite"];
type Role = Schemas["Role"];

function InviteLink({
  home,
  made,
  onClose,
}: {
  readonly home: RoleHome;
  readonly made: Schemas["InviteCreated"];
  readonly onClose: () => void;
}) {
  const list = useCapability({ action: "invite.list", targets: homeTargets(home) });
  const withdraw = useCapability({
    action: "invite.withdraw",
    targets: { resource: made.invite.id },
  });
  const [confirming, setConfirming] = useState(false);
  if (confirming)
    return (
      <WithdrawDialog
        home={home}
        invite={made.invite}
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
              Withdraw
            </GatedButton>
          ) : null}
          <Button onClick={onClose}>Done</Button>
        </>
      }
    >
      <CopyField text={inviteLinkOf(globalThis.location.origin, made.code)} what="Invite link" />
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
      <Field label="Role" hint={roleSummaryOf(roleId, scope)}>
        {(id, hint) => (
          <Select
            id={id}
            aria-describedby={hint}
            value={roleId}
            options={roleOptions(roles, home)}
            onValueChange={onRole}
          />
        )}
      </Field>
    </>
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
  readonly onMade: (made: Schemas["InviteCreated"] | undefined) => void;
  readonly onClose: () => void;
}) {
  const roleGate = useCapability({ action: "role.list", targets: homeTargets(home) });
  const listed = useQuery({ ...rolesQuery(home), enabled: roleGate.allowed });
  const roles = (roleGate.allowed ? listed.data?.roles : undefined) ?? builtInRolesOf(home);
  const create = useCreateInvite(home);
  // A node role is held on the node alone: there is no place to pick.
  const fixed = home === NODE_HOME ? NODE_HOME : fixedScope;
  const [scope, setScope] = useState(fixed ?? homeScope(home));
  const [roleId, setRole] = useState<string>(() => viewerRoleOf(home));
  const current = roles.find((role) => role.id === roleId);
  const grant = useCapability({ action: "invite.create", targets: { scope, role: roleId } });
  return (
    <FormDialog
      title={home === NODE_HOME ? "Invite to this node" : "Create invite link"}
      description="Only the first person to use this link can join. It expires in 7 days."
      submitLabel="Create invite link"
      pending={create.isPending}
      ready={current !== undefined && !create.isPending}
      gate={grant}
      error={create.error}
      onSubmit={() => create.mutate({ scope, roleId }, { onSuccess: onMade })}
      onClose={onClose}
    >
      {fixed === undefined ? (
        <PlaceAndRole
          org={home}
          roles={roles}
          scope={scope}
          roleId={roleId}
          onScope={setScope}
          onRole={setRole}
        />
      ) : (
        <FixedRole home={home} scope={scope} roleId={roleId} roles={roles} onRole={setRole} />
      )}
      {roleGate.allowed && listed.isError ? (
        <ProblemBanner
          error={listed.error}
          title="Could not refresh roles"
          onRetry={() => void listed.refetch()}
        />
      ) : null}
      {roleGate.state === "failed" ? (
        <ProblemBanner error={roleGate.error} onRetry={roleGate.retry} />
      ) : null}
      {current ? (
        <details className="group rounded-lg border px-3">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-2.5 text-sm font-medium focus-ring group-open:border-b [&::-webkit-details-marker]:hidden">
            Permissions
            <ChevronDown
              aria-hidden
              className="size-4 text-muted-foreground group-open:rotate-180"
            />
          </summary>
          <RoleDetails levels={current.levels} scope={scope} />
        </details>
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
  const [created, setCreated] = useState<Schemas["InviteCreated"] | null>(null);
  return created === null ? (
    <InviteForm
      home={home}
      {...(fixedScope === undefined ? {} : { fixedScope })}
      onMade={(made) => (made === undefined ? onClose() : setCreated(made))}
      onClose={onClose}
    />
  ) : (
    <InviteLink home={home} made={created} onClose={onClose} />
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
  return (
    <li className="grid grid-cols-label-value items-center gap-x-3 gap-y-1 px-4 py-2.5 @md:flex">
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <RoleIcon id={invite.roleId} className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate font-medium">{roleNameOf(roles, invite.roleId)}</span>
          <span className="shrink-0 text-muted-foreground">{" on "}</span>
          <ScopeName org={home} scope={invite.scope} plain />
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
          Created by{" "}
          {author === undefined ? (
            <CopyableValue text={invite.createdBy} truncate what="Creator ID" />
          ) : (
            <span className="max-w-full truncate">{author}</span>
          )}
          <Time className="ml-1" at={invite.createdAt} />
        </div>
      </div>
      <InviteState invite={invite} />
      {invite.state === "pending" ? (
        <GatedButton
          className="col-start-2 row-start-1 row-end-3 ml-auto pointer-coarse:min-h-10"
          gate={withdraw}
          size="sm"
          variant="outline"
          onClick={onWithdraw}
        >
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
  onWithdrawn = onClose,
}: {
  readonly home: RoleHome;
  readonly invite: Invite;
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
      This link will stop working immediately.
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
    useHoldsOnNode("access", "read") &&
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
  const now = useNow();
  const links = invites.data && visibleInvites(invites.data.invites, scope, now);
  const authors = useAuthors(home, scope ?? homeScope(home), links);
  const title =
    scope === undefined
      ? "Invite links"
      : scope.startsWith("unit:")
        ? "Pending server invites"
        : "Pending project invites";
  if (scope !== undefined && !invites.isError && !links?.length && withdrawing === null)
    return null;
  return (
    <Card>
      <CardHeader
        title={
          <>
            <Link2 aria-hidden className="size-4 text-muted-foreground" />
            {title}
          </>
        }
        count={links?.length}
      />
      <Loaded query={invites} className="m-4">
        {() =>
          !links?.length ? (
            <EmptyState icon="link" title="No invite links" />
          ) : (
            <ul aria-label={title} className="@container divide-y divide-border/60 text-sm">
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
        <WithdrawDialog home={home} invite={withdrawing} onClose={() => setWithdrawing(null)} />
      )}
    </Card>
  );
}

export function InvitesCard(props: InviteListProps) {
  const gate = useCapability({ action: "invite.list", targets: homeTargets(props.home) });
  if (gate.state === "failed") return <ProblemBanner error={gate.error} onRetry={gate.retry} />;
  return gate.allowed ? <InviteList {...props} /> : null;
}
