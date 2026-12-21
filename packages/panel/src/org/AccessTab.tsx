import { useQuery } from "@tanstack/react-query";
import { UserPlus, Users, UserRoundCog } from "lucide-react";
import { useState } from "react";

import { meQuery } from "../api/auth.ts";
import { useCapability } from "../api/capabilities.ts";
import { orgQuery } from "../api/catalog.ts";
import { membershipsQuery } from "../api/orgAdmin.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { SharesSection } from "../shares/SharesSection.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { AddMemberButton, AddMemberDialog } from "./AddMember.tsx";
import { InviteDialog, InvitesCard } from "./Invites.tsx";
import { type Place, scopeOf } from "./nearest.ts";
import { WhoHasAccess } from "./WhoHasAccess.tsx";

function ManageMembers({ org }: { readonly org: string }) {
  const members = useCapability({ action: "member.list", targets: { scope: `org:${org}` } });
  const manage = useCapability({ action: "member.grant", targets: { scope: `org:${org}` } });
  if (!members.allowed || !manage.allowed) return null;
  return (
    <Tooltip content="Manage organisation members">
      <Link
        to={paths.org(org, "members")}
        aria-label="Manage organisation members"
        className="touch-target inline-flex h-8 min-w-8 items-center justify-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground focus-ring hover:bg-muted hover:text-foreground max-md:min-w-11 any-pointer-coarse:min-w-11"
      >
        <UserRoundCog aria-hidden className="hidden size-4 @sm:inline" />
        Manage
      </Link>
    </Tooltip>
  );
}

function AccessList({
  target,
  customImage,
}: {
  readonly target: Extract<Place, { readonly kind: "project" | "unit" }>;
  readonly customImage: boolean;
}) {
  const scope = scopeOf(target);
  const memberships = useQuery(membershipsQuery(scope));
  const recipesOnly = useQuery(orgQuery(target.org)).data?.organisation.recipePolicy.recipesOnly;
  const inviteGate = useCapability({ action: "invite.create", targets: { scope } });
  const me = useQuery(meQuery).data?.person.id;
  const [dialog, setDialog] = useState<"invite" | "add" | null>(null);
  return (
    <div className="flex flex-col gap-2 md:gap-4">
      <WhoHasAccess
        title={
          <>
            <Users aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span>Who has access</span>
          </>
        }
        target={target}
        query={memberships}
        me={me}
        recipesOnly={recipesOnly}
        customImage={customImage}
        actions={
          <>
            <ManageMembers org={target.org} />
            <AddMemberButton scope={scope} onClick={() => setDialog("add")} />
            <GatedButton
              gate={inviteGate}
              size="toolbar"
              variant="outline"
              onClick={() => setDialog("invite")}
            >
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
    </div>
  );
}

/** Who can do what on a project or a server, and the invites and shares that let more in. */
export function AccessTab({
  target,
  customImage = false,
}: {
  readonly target: Extract<Place, { readonly kind: "project" | "unit" }>;
  /** The server runs a custom image, not a recipe. */
  readonly customImage?: boolean;
}) {
  return <AccessList key={scopeOf(target)} target={target} customImage={customImage} />;
}
