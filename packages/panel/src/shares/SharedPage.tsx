import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import { orgQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { orgSharesQuery } from "../api/shares.ts";
import { OrgName } from "../org/ScopeName.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { CopyableId } from "../ui/CopyButton.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Page, Section } from "../ui/Page.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Time } from "../ui/Time.tsx";
import { ShareDialog } from "./ShareDialog.tsx";
import { activeShares, bySource } from "./shares.ts";
import { GrantNote, RevokeButton, RevokeShareDialog } from "./SharesSection.tsx";

type Share = Schemas["Share"];

function IncomingRow({
  share,
  onRevoke,
}: {
  readonly share: Share;
  readonly onRevoke: () => void;
}) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm">
      <span className="min-w-0 flex-1 basis-56 truncate font-medium">{share.name}</span>
      <span className="inline-flex gap-1 text-xs text-muted-foreground">
        Shared <Time at={share.createdAt} />
      </span>
      <RevokeButton share={share} onRevoke={onRevoke} />
    </li>
  );
}

function Incoming({
  org,
  incoming,
}: {
  readonly org: string;
  readonly incoming: ReadonlyArray<Share>;
}) {
  const [revoking, setRevoking] = useState<Share | null>(null);
  const groups = bySource(incoming);
  if (groups.length === 0) {
    return (
      <Card>
        <EmptyState icon="link" title="Nothing shared with this organisation">
          <span className="flex flex-col items-center gap-2">
            Other organisations can share servers from their Access tab using this
            organisation&apos;s ID:
            <CopyableId id={org} what="Organisation ID" />
          </span>
        </EmptyState>
      </Card>
    );
  }
  return (
    <>
      {groups.map((group) => (
        <Card key={group.name}>
          <CardHeader title={`From ${group.name}`} count={group.shares.length} />
          <GrantNote>Servers here can start after these. Nothing else of them is shown.</GrantNote>
          <ul aria-label={`Shared by ${group.name}`} className="divide-y divide-border/60">
            {group.shares.map((share) => (
              <IncomingRow key={share.id} share={share} onRevoke={() => setRevoking(share)} />
            ))}
          </ul>
        </Card>
      ))}
      {revoking === null ? null : (
        <RevokeShareDialog share={revoking} incoming onClose={() => setRevoking(null)} />
      )}
    </>
  );
}

function Outgoing({
  org,
  outgoing,
}: {
  readonly org: string;
  readonly outgoing: ReadonlyArray<Share>;
}) {
  const [sharing, setSharing] = useState(false);
  const [revoking, setRevoking] = useState<Share | null>(null);
  const live = activeShares(outgoing);
  return (
    <Card>
      <CardHeader
        title="Shared by this organisation"
        count={live.length}
        actions={
          <Button size="sm" variant="outline" onClick={() => setSharing(true)}>
            <Icon name="plus" />
            Share with organisation
          </Button>
        }
      />
      <GrantNote>
        Other organisations can start their servers after shared servers. Server details remain
        private.
      </GrantNote>
      {live.length === 0 ? (
        <p className="px-4 py-6 text-center text-sm text-muted-foreground">
          Nothing shared yet. Share a server here, or from its Access tab.
        </p>
      ) : (
        <ul aria-label="Shared by this organisation" className="divide-y divide-border/60">
          {live.map((share) => (
            <li
              key={share.id}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm"
            >
              <span className="flex min-w-0 flex-1 basis-56 flex-wrap items-center gap-x-1.5">
                <span className="font-medium">{share.name}</span>
                <span className="text-muted-foreground">with</span>
                <OrgName org={share.receivingOrganisationId} />
              </span>
              <span className="inline-flex gap-1 text-xs text-muted-foreground">
                Shared <Time at={share.createdAt} />
              </span>
              <RevokeButton share={share} onRevoke={() => setRevoking(share)} />
            </li>
          ))}
        </ul>
      )}
      {sharing ? (
        <ShareDialog org={org} scope={null} outgoing={outgoing} onClose={() => setSharing(false)} />
      ) : null}
      {revoking === null ? null : (
        <RevokeShareDialog share={revoking} onClose={() => setRevoking(null)} />
      )}
    </Card>
  );
}

export function SharedPage({ org }: { readonly org: string }) {
  const name = useQuery(orgQuery(org)).data?.organisation.name;
  const gate = useCapability({ action: "share.list", targets: { org } });
  const shares = useQuery({ ...orgSharesQuery(org), enabled: gate.allowed });
  return (
    <Page
      title="Shared"
      description={name === undefined ? undefined : `Servers shared with or by ${name}.`}
    >
      {gate.state === "denied" ? (
        <EmptyState icon="lock" title="Only members can view this organisation's shares" />
      ) : gate.state === "failed" ? (
        <ProblemBanner
          title="Could not check your permissions"
          error={gate.error}
          onRetry={gate.retry}
        />
      ) : (
        <Loaded query={shares}>
          {(overview) => (
            <>
              <Section title="Shared with this organisation">
                <Incoming org={org} incoming={overview.incoming} />
              </Section>
              <Outgoing org={org} outgoing={overview.outgoing} />
            </>
          )}
        </Loaded>
      )}
    </Page>
  );
}
