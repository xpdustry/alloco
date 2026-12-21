import { useQuery } from "@tanstack/react-query";
import { ArrowDownLeft, ArrowUpRight } from "lucide-react";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import { orgQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { orgSharesQuery } from "../api/shares.ts";
import { metaOf } from "../navigation/routes.ts";
import { ScopeLabel } from "../navigation/SettingsNav.tsx";
import { OrgName } from "../org/ScopeName.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardBody, CardHeader } from "../ui/Card.tsx";
import { CopyableId } from "../ui/CopyButton.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Page } from "../ui/Page.tsx";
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
      <span className="min-w-0 flex-1 basis-56 font-medium wrap-anywhere">{share.name}</span>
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
  return (
    <Card>
      <CardHeader
        title={
          <>
            <ArrowDownLeft aria-hidden className="size-4 text-muted-foreground" />
            Incoming
          </>
        }
        count={activeShares(incoming).length}
      />
      {groups.length === 0 ? (
        <CardBody className="flex flex-col items-start gap-2 text-sm text-muted-foreground">
          <p>Give another organisation this ID so they can share a server with you.</p>
          <CopyableId id={org} what="Organisation ID" />
        </CardBody>
      ) : (
        <>
          <GrantNote>
            Your servers can wait for these servers to start. Their settings remain private.
          </GrantNote>
          {groups.map((group) => (
            <section key={group.name} className="border-b last:border-b-0">
              <h3 className="flex items-center gap-2 border-b border-border/60 bg-muted/30 px-4 py-2 text-xs font-medium wrap-anywhere text-muted-foreground">
                From {group.name}
                <Badge tone="neutral" className="tabular-nums">
                  {group.shares.length}
                </Badge>
              </h3>
              <ul aria-label={`Shared by ${group.name}`} className="divide-y divide-border/60">
                {group.shares.map((share) => (
                  <IncomingRow key={share.id} share={share} onRevoke={() => setRevoking(share)} />
                ))}
              </ul>
            </section>
          ))}
        </>
      )}
      {revoking === null ? null : (
        <RevokeShareDialog share={revoking} incoming onClose={() => setRevoking(null)} />
      )}
    </Card>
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
        title={
          <>
            <ArrowUpRight aria-hidden className="size-4 text-muted-foreground" />
            Outgoing
          </>
        }
        count={live.length}
        actions={
          <Button size="sm" variant="outline" onClick={() => setSharing(true)}>
            <Icon name="plus" />
            Share server
          </Button>
        }
      />
      {live.length === 0 ? (
        <CardBody className="text-sm text-muted-foreground">
          No servers shared yet. A share lets another organisation wait for your server to start
          without seeing its settings.
        </CardBody>
      ) : (
        <>
          <GrantNote>
            Other organisations can start their servers after shared servers. Server details remain
            private.
          </GrantNote>
          <ul aria-label="Shared by this organisation" className="divide-y divide-border/60">
            {live.map((share) => (
              <li
                key={share.id}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm"
              >
                <span className="flex min-w-0 flex-1 basis-56 flex-wrap items-center gap-x-1.5">
                  <span className="font-medium wrap-anywhere">{share.name}</span>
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
        </>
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
      title="Shared servers"
      eyebrow={<ScopeLabel scope="org" name={name} />}
      up={metaOf({ page: "shared", org }).parent}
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
            <div className="@container">
              <div className="grid gap-2 @3xl:grid-cols-2 desk:gap-5">
                <Incoming org={org} incoming={overview.incoming} />
                <Outgoing org={org} outgoing={overview.outgoing} />
              </div>
            </div>
          )}
        </Loaded>
      )}
    </Page>
  );
}
