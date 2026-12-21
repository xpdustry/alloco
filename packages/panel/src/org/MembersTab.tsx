import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { orgQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { membershipsQuery } from "../api/orgAdmin.ts";
import { navigate, paths } from "../navigation/router.ts";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { AddMemberButton, AddMemberDialog } from "./AddMember.tsx";
import { InviteDialog, InvitesCard, useOrgInviteGate } from "./Invites.tsx";
import { WhoHasAccess } from "./WhoHasAccess.tsx";

function MembersActions({
  org,
  onOpen,
}: {
  readonly org: string;
  readonly onOpen: (dialog: "invite" | "add") => void;
}) {
  const invite = useOrgInviteGate(org);
  return (
    <>
      <AddMemberButton scope={`org:${org}`} onClick={() => onOpen("add")} />
      <GatedButton gate={invite} size="toolbar" variant="default" onClick={() => onOpen("invite")}>
        <Icon name="plus" />
        Invite
      </GatedButton>
    </>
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
  const recipesOnly = useQuery(orgQuery(org)).data?.organisation.recipePolicy.recipesOnly;
  const [dialog, setDialog] = useState<"invite" | "add" | null>(null);
  return (
    <>
      <WhoHasAccess
        title="Members"
        target={{ kind: "org", org }}
        query={memberships}
        me={me.person.id}
        role={role}
        recipesOnly={recipesOnly}
        onRole={(next) => navigate(paths.org(org, "members", next), { replace: true })}
        actions={<MembersActions org={org} onOpen={setDialog} />}
      />
      {dialog === "invite" ? <InviteDialog home={org} onClose={() => setDialog(null)} /> : null}
      {dialog === "add" ? <AddMemberDialog org={org} onClose={() => setDialog(null)} /> : null}
    </>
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
    <div className="flex flex-col gap-2 desk:gap-5">
      <MembersCard org={org} me={me} role={role} />
      <InvitesCard home={org} />
    </div>
  );
}
