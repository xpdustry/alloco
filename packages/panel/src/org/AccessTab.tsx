import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { meQuery, rolesQuery } from "../api/auth.ts";
import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { membershipsQuery } from "../api/orgAdmin.ts";
import { SharesSection } from "../shares/SharesSection.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { roleNameOf } from "./grid.ts";
import { InviteDialog } from "./Invites.tsx";
import { PersonLabel } from "./MemberRow.tsx";
import { ScopeName } from "./ScopeName.tsx";

type Membership = Schemas["Membership"];

function HolderRow({
  org,
  membership,
  roles,
  me,
}: {
  readonly org: string;
  readonly membership: Membership;
  readonly roles: ReadonlyArray<Schemas["Role"]> | undefined;
  readonly me: string | undefined;
}) {
  return (
    <li className="grid items-center gap-x-4 gap-y-2 px-4 py-2.5 md:grid-cols-access">
      <PersonLabel person={membership.person} me={me} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-9 md:contents">
        <span>
          <Badge tone="outline">{roleNameOf(roles, membership.roleId)}</Badge>
        </span>
        <span className="min-w-0 text-sm">
          <ScopeName org={org} scope={membership.scope} />
        </span>
      </div>
    </li>
  );
}

export function AccessTab({ org, scope }: { readonly org: string; readonly scope: string }) {
  const memberships = useQuery(membershipsQuery(scope));
  const roleGate = useCapability({ action: "role.list", targets: { org } });
  const roles = useQuery({ ...rolesQuery(org), enabled: roleGate.allowed }).data?.roles;
  const inviteGate = useCapability({ action: "invite.create", targets: { scope } });
  const me = useQuery(meQuery).data?.person.id;
  const [inviting, setInviting] = useState(false);
  return (
    <div className="flex flex-col gap-5">
      <Card>
        <CardHeader
          title="People with access"
          count={memberships.data?.memberships.length}
          actions={
            <GatedButton
              gate={inviteGate}
              size="sm"
              variant="outline"
              onClick={() => setInviting(true)}
            >
              <Icon name="plus" />
              Invite
            </GatedButton>
          }
        />
        <Loaded query={memberships} className="m-4">
          {({ memberships: list }) =>
            list.length === 0 ? (
              <EmptyState icon="users" title="No members yet" />
            ) : (
              <>
                <div
                  aria-hidden
                  className="hidden h-9 grid-cols-access items-center gap-x-4 border-b px-4 text-xs font-medium text-muted-foreground md:grid"
                >
                  <span>Person</span>
                  <span>Role</span>
                  <span>Scope</span>
                </div>
                <ul aria-label="People with access" className="divide-y divide-border/60 text-sm">
                  {list.map((membership) => (
                    <HolderRow
                      key={membership.id}
                      org={org}
                      membership={membership}
                      roles={roles}
                      me={me}
                    />
                  ))}
                </ul>
              </>
            )
          }
        </Loaded>
        {inviting ? (
          <InviteDialog home={org} fixedScope={scope} onClose={() => setInviting(false)} />
        ) : null}
      </Card>
      <SharesSection org={org} scope={scope} />
    </div>
  );
}
