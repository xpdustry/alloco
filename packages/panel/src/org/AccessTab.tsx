import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { meQuery } from "../api/auth.ts";
import { useCapability } from "../api/capabilities.ts";
import { orgQuery } from "../api/catalog.ts";
import { membershipsQuery } from "../api/orgAdmin.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { SharesSection } from "../shares/SharesSection.tsx";
import { AddButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { AddMemberButton, AddMemberDialog } from "./AddMember.tsx";
import { InviteDialog, InvitesCard } from "./Invites.tsx";
import { type Place, scopeOf } from "./nearest.ts";
import { NOTE_LINK, WhoHasAccess } from "./WhoHasAccess.tsx";

type Target = Extract<Place, { readonly kind: "project" | "unit" }>;

function ManageMembers({ org }: { readonly org: string }) {
  const members = useCapability({ action: "member.list", targets: { scope: `org:${org}` } });
  const manage = useCapability({ action: "member.grant", targets: { scope: `org:${org}` } });
  if (!members.allowed || !manage.allowed) return null;
  return (
    <Link to={paths.org(org, "members")} className={NOTE_LINK}>
      Manage organisation members
    </Link>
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
        elsewhere={<ManageMembers org={target.org} />}
        actions={
          <>
            <AddMemberButton scope={scope} onClick={() => setDialog("add")} />
            <AddButton gate={inviteGate} onClick={() => setDialog("invite")}>
              <Icon name="link" className="@max-md/group:hidden" />
              Invite
            </AddButton>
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
