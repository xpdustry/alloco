import { useQuery } from "@tanstack/react-query";
import { UserPlus, Users, UserRoundCog } from "lucide-react";
import { useState } from "react";

import { meQuery, rolesQuery } from "../api/auth.ts";
import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { membershipsQuery } from "../api/orgAdmin.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { SharesSection } from "../shares/SharesSection.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Time } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { roleNameOf } from "./grid.ts";
import { InviteDialog, InvitesCard } from "./Invites.tsx";
import { PersonLabel } from "./MemberRow.tsx";
import { type Holder, peopleWithAccess } from "./members.ts";
import { RoleBadge } from "./RoleAccess.tsx";

interface Place {
  readonly org: string;
  readonly scope: string;
}

function HolderRow({
  org,
  scope,
  holder,
  roles,
  me,
}: Place & {
  readonly holder: Holder;
  readonly roles: ReadonlyArray<Schemas["Role"]> | undefined;
  readonly me: string | undefined;
}) {
  return (
    <li className="px-4 py-2.5 transition-colors focus-within:bg-accent/40 hover:bg-accent/40 @xs:@max-sm:px-3">
      <div className="grid items-center gap-x-2 gap-y-1 @xs:grid-cols-access-compact @sm:gap-x-3 @sm:gap-y-1.5 @xl:grid-cols-access">
        <PersonLabel person={holder.person} me={me} />
        {holder.grants.map((grant) => (
          <div key={grant.id} className="contents">
            <div className="flex min-w-0 @max-xs:pl-9 @xs:col-start-2">
              <RoleBadge
                org={org}
                roles={roles}
                scope={grant.scope}
                roleId={grant.roleId}
                direct={grant.scope === scope}
              />
            </div>
            <span className="hidden text-right text-xs text-muted-foreground @xl:block">
              <span className="sr-only">Added </span>
              <Time at={grant.createdAt} />
            </span>
          </div>
        ))}
      </div>
    </li>
  );
}

function ManageMembers({ org }: { readonly org: string }) {
  const members = useCapability({ action: "member.list", targets: { scope: `org:${org}` } });
  const manage = useCapability({ action: "member.grant", targets: { scope: `org:${org}` } });
  if (!members.allowed || !manage.allowed) return null;
  return (
    <Tooltip content="Manage organisation members">
      <Link
        to={paths.org(org, "members")}
        aria-label="Manage organisation members"
        className="inline-flex min-h-7 min-w-7 items-center justify-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground focus-ring hover:bg-muted hover:text-foreground pointer-coarse:min-h-10 pointer-coarse:min-w-10"
      >
        <UserRoundCog aria-hidden className="size-4" />
        <span className="hidden @sm:inline">Manage</span>
      </Link>
    </Tooltip>
  );
}

function AccessList({ org, scope }: Place) {
  const memberships = useQuery(membershipsQuery(scope));
  const roleGate = useCapability({ action: "role.list", targets: { org } });
  const listed = useQuery({ ...rolesQuery(org), enabled: roleGate.allowed });
  const roles = roleGate.allowed ? listed.data?.roles : undefined;
  const inviteGate = useCapability({ action: "invite.create", targets: { scope } });
  const me = useQuery(meQuery).data?.person.id;
  const [inviting, setInviting] = useState(false);
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const people = memberships.data && peopleWithAccess(memberships.data.memberships, scope);
  const visible = people?.filter(
    ({ person, grants }) =>
      person.username.toLowerCase().includes(query) ||
      grants.some(({ roleId }) => roleNameOf(roles, roleId).toLowerCase().includes(query)),
  );
  return (
    <div className="flex flex-col gap-4">
      <Card className="@container">
        <CardHeader
          title={
            <>
              <Users aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span>Members</span>
            </>
          }
          count={
            query && people && visible ? `${visible.length} of ${people.length}` : people?.length
          }
          actions={
            <>
              <ManageMembers org={org} />
              <GatedButton
                className="pointer-coarse:min-h-10"
                gate={inviteGate}
                size="sm"
                variant="outline"
                onClick={() => setInviting(true)}
              >
                <UserPlus aria-hidden />
                Invite
              </GatedButton>
            </>
          }
        />
        <Loaded query={memberships} className="m-4">
          {() => (
            <>
              {(people && people.length > 5) || search ? (
                <div className="border-b px-4 py-2.5">
                  <QuickFilter
                    label="Find a person or role"
                    className="max-w-sm pointer-coarse:min-h-10 pointer-coarse:[&_button]:size-10"
                    value={search}
                    onChange={setSearch}
                  />
                </div>
              ) : null}
              {visible?.length ? (
                <>
                  <div
                    aria-hidden
                    className="hidden h-9 grid-cols-access-compact items-center gap-x-3 border-b bg-muted/20 px-4 text-xs font-medium text-muted-foreground @sm:grid @xl:grid-cols-access"
                  >
                    <span>Person</span>
                    <span>Access</span>
                    <span className="hidden text-right @xl:block">Added</span>
                  </div>
                  <ul aria-label="People with access" className="divide-y divide-border/60 text-sm">
                    {visible.map((holder) => (
                      <HolderRow
                        key={holder.person.id}
                        org={org}
                        scope={scope}
                        holder={holder}
                        roles={roles}
                        me={me}
                      />
                    ))}
                  </ul>
                </>
              ) : (
                <EmptyState icon="users" title={query ? "No matches" : "No members yet"} />
              )}
            </>
          )}
        </Loaded>
        {inviting ? (
          <InviteDialog home={org} fixedScope={scope} onClose={() => setInviting(false)} />
        ) : null}
      </Card>
      <InvitesCard home={org} scope={scope} />
      <SharesSection org={org} scope={scope} />
    </div>
  );
}

export function AccessTab(props: Place) {
  return <AccessList key={props.scope} {...props} />;
}
