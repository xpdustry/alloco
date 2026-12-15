import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import { orgsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { orgSharesQuery, useRevokeShare } from "../api/shares.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { OrgName } from "../org/ScopeName.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Time } from "../ui/Time.tsx";
import { ShareDialog } from "./ShareDialog.tsx";
import { serverOf, sharesOf } from "./shares.ts";

type Share = Schemas["Share"];

export function GrantNote({ children }: { readonly children: ReactNode }) {
  return <p className="border-b px-4 py-2.5 text-xs text-muted-foreground">{children}</p>;
}

export function RevokeShareDialog({
  share,
  incoming = false,
  onClose,
}: {
  readonly share: Share;
  readonly incoming?: boolean;
  readonly onClose: () => void;
}) {
  const revoke = useRevokeShare();
  return (
    <ConfirmDialog
      title="Revoke share?"
      confirmLabel="Revoke"
      pending={revoke.isPending}
      error={revoke.error}
      onClose={onClose}
      onConfirm={() => revoke.mutate(share.id, { onSuccess: onClose })}
    >
      {incoming ? "This organisation's" : "The receiving organisation's"} servers will skip this
      dependency and log a warning.
    </ConfirmDialog>
  );
}

export function RevokeButton({
  share,
  onRevoke,
}: {
  readonly share: Share;
  readonly onRevoke: () => void;
}) {
  const gate = useCapability({ action: "share.revoke", targets: { resource: share.id } });
  return (
    <GatedButton
      gate={gate}
      size="sm"
      className="pointer-coarse:min-h-10"
      variant="outline"
      onClick={onRevoke}
    >
      Revoke
    </GatedButton>
  );
}

function ShareRow({ share, onRevoke }: { readonly share: Share; readonly onRevoke: () => void }) {
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5 text-sm">
      <span className="min-w-0 flex-1 basis-48">
        <OrgName org={share.receivingOrganisationId} />
      </span>
      <span className="inline-flex gap-1 text-xs text-muted-foreground">
        Shared <Time at={share.createdAt} />
      </span>
      <RevokeButton share={share} onRevoke={onRevoke} />
    </li>
  );
}

function SharesCard({
  org,
  scope,
  outgoing,
  covering,
}: {
  readonly org: string;
  readonly scope: string;
  readonly outgoing: ReadonlyArray<Share>;
  readonly covering: ReadonlyArray<Share>;
}) {
  const create = useCapability({ action: "share.create", targets: { scope } });
  const [sharing, setSharing] = useState(false);
  const [revoking, setRevoking] = useState<Share | null>(null);
  return (
    <Card>
      <CardHeader
        title={
          <>
            <Icon name="link" className="text-muted-foreground" />
            Startup sharing
          </>
        }
        description="Other organisations can start their servers after this one. Server details stay private."
        className={covering.length === 0 ? "border-b-0" : undefined}
        count={covering.length}
        stack
        actions={
          <>
            <Link
              to={paths.shared(org)}
              className="text-xs text-muted-foreground hover:text-foreground hover:underline"
            >
              All shares
            </Link>
            <GatedButton gate={create} size="sm" variant="outline" onClick={() => setSharing(true)}>
              <Icon name="plus" />
              Share
            </GatedButton>
          </>
        }
      />
      {covering.length > 0 ? (
        <ul aria-label="Shared with other organisations" className="divide-y divide-border/60">
          {covering.map((share) => (
            <ShareRow key={share.id} share={share} onRevoke={() => setRevoking(share)} />
          ))}
        </ul>
      ) : null}
      {sharing ? (
        <ShareDialog
          org={org}
          scope={scope}
          outgoing={outgoing}
          onClose={() => setSharing(false)}
        />
      ) : null}
      {revoking === null ? null : (
        <RevokeShareDialog share={revoking} onClose={() => setRevoking(null)} />
      )}
    </Card>
  );
}

export function SharesSection({ org, scope }: { readonly org: string; readonly scope: string }) {
  const gate = useCapability({ action: "share.list", targets: { org } });
  const shares = useQuery({
    ...orgSharesQuery(org),
    enabled: gate.allowed && serverOf(scope) !== null,
  });
  const alone = useQuery(orgsQuery).data?.organisations.length === 1;
  if (!gate.allowed || serverOf(scope) === null) return null;
  return (
    <Loaded query={shares}>
      {(overview) => {
        const covering = sharesOf(overview.outgoing, scope);
        return alone && covering.length === 0 ? null : (
          <SharesCard org={org} scope={scope} outgoing={overview.outgoing} covering={covering} />
        );
      }}
    </Loaded>
  );
}
