import { useQuery } from "@tanstack/react-query";
import { UserPlus, UserRoundCog } from "lucide-react";
import { useState } from "react";

import { meQuery } from "../api/auth.ts";
import { useCapability } from "../api/capabilities.ts";
import { orgQuery } from "../api/catalog.ts";
import { membershipsQuery } from "../api/orgAdmin.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { SharesSection } from "../shares/SharesSection.tsx";
import { Button } from "../ui/Button.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { AddMemberButton, AddMemberDialog } from "./AddMember.tsx";
import { InviteDialog, InvitesCard } from "./Invites.tsx";
import { type Place, scopeOf } from "./nearest.ts";
import { WhoHasAccess } from "./WhoHasAccess.tsx";

type Target = Extract<Place, { readonly kind: "project" | "unit" }>;

function ManageMembers({ org }: { readonly org: string }) {
  const members = useCapability({ action: "member.list", targets: { scope: `org:${org}` } });
  const manage = useCapability({ action: "member.grant", targets: { scope: `org:${org}` } });
  if (!members.allowed || !manage.allowed) return null;
  return (
    <Tooltip content="Manage organisation members">
      <Button
        variant="outline"
        nativeButton={false}
        aria-label="Manage organisation members"
        render={<Link to={paths.org(org, "members")} />}
      >
        <UserRoundCog aria-hidden className="@max-sm/group:hidden" />
        Manage
      </Button>
    </Tooltip>
  );
}

/** Who can do what on a project or a server, and the invites and shares that let more in. */
export function AccessTab({ target }: { readonly target: Target }) {
  return <AccessList key={scopeOf(target)} target={target} />;
}

function AccessList({ target }: { readonly target: Target }) {
  const scope = scopeOf(target);
  const memberships = useQuery(membershipsQuery(scope));
  const recipesOnly = useQuery(orgQuery(target.org)).data?.organisation.recipePolicy.recipesOnly;
  const inviteGate = useCapability({ action: "invite.create", targets: { scope } });
  const me = useQuery(meQuery).data?.person.id;
  const [dialog, setDialog] = useState<"invite" | "add" | null>(null);
  return (
    <>
      <WhoHasAccess
        title="Who has access"
        target={target}
        query={memberships}
        me={me}
        recipesOnly={recipesOnly}
        actions={
          <>
            <ManageMembers org={target.org} />
            <AddMemberButton scope={scope} onClick={() => setDialog("add")} />
            <GatedButton gate={inviteGate} variant="outline" onClick={() => setDialog("invite")}>
              <UserPlus aria-hidden />
              Invite
            </GatedButton>
          </>
        }
      />
      {dialog === "invite" ? (
        <InviteDialog home={target.org} fixedScope={scope} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === "add" ? (
        <AddMemberDialog org={target.org} at={scope} onClose={() => setDialog(null)} />
      ) : null}
      <InvitesCard home={target.org} scope={scope} />
      <SharesSection org={target.org} scope={scope} />
    </>
  );
}
