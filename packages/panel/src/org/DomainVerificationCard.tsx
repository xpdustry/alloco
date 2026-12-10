import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { type Capability, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { orgDomainVerificationQuery, useRevokeProvenZone } from "../api/network.ts";
import { Card, CardBody, CardHeader } from "../ui/Card.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyButton } from "../ui/CopyButton.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Time } from "../ui/Time.tsx";

type Verification = Schemas["OrgDomainVerification"];

function ZoneRecord({ value }: { readonly value: string }) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs text-muted-foreground">
        Publish this TXT record at the apex of a zone to prove it once, for every hostname beneath
        it.
      </p>
      <dl className="flex flex-col gap-2 rounded-lg border p-3 text-xs">
        <div className="flex min-w-0 items-center gap-3">
          <dt className="w-12 shrink-0 text-muted-foreground">Name</dt>
          <dd className="min-w-0 font-mono break-all">_alloco-verify.&lt;zone&gt;</dd>
        </div>
        <div className="flex min-w-0 items-center gap-3">
          <dt className="w-12 shrink-0 text-muted-foreground">Value</dt>
          <dd className="flex min-w-0 items-center gap-1">
            <span className="min-w-0 font-mono break-all">{value}</span>
            <CopyButton text={value} what="TXT value" />
          </dd>
        </div>
      </dl>
    </div>
  );
}

function Zones({
  org,
  zones,
  gate,
}: {
  readonly org: string;
  readonly zones: Verification["zones"];
  readonly gate: Capability;
}) {
  const revoke = useRevokeProvenZone(org);
  const [asking, setAsking] = useState<string | null>(null);
  if (zones.length === 0) {
    return <p className="text-xs text-muted-foreground">No proven zones yet.</p>;
  }
  return (
    <>
      <ul aria-label="Proven zones" className="divide-y rounded-lg border">
        {zones.map((zone) => (
          <li key={zone.zone} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
            <span className="min-w-0 flex-1 font-mono text-xs break-all">{zone.zone}</span>
            <span className="text-xs text-muted-foreground">
              Proven <Time at={zone.verifiedAt} />
            </span>
            <GatedButton
              gate={gate}
              size="xs"
              variant="ghost"
              aria-label={`Revoke ${zone.zone}`}
              onClick={() => setAsking(zone.zone)}
            >
              Revoke
            </GatedButton>
          </li>
        ))}
      </ul>
      {asking === null ? null : (
        <ConfirmDialog
          title={`Revoke ${asking}?`}
          confirmLabel="Revoke zone"
          pending={revoke.isPending}
          error={revoke.error}
          onClose={() => setAsking(null)}
          onConfirm={() => revoke.mutate(asking, { onSuccess: () => setAsking(null) })}
        >
          New claims beneath it need their own TXT record again. Domains already verified keep their
          owner.
        </ConfirmDialog>
      )}
    </>
  );
}

function Body({
  org,
  verification,
}: {
  readonly org: string;
  readonly verification: Verification;
}) {
  const gate = useCapability({ action: "org.setDomainVerification", targets: { org } });
  return (
    <CardBody className="flex flex-col gap-5">
      <ZoneRecord value={verification.zoneRecordValue} />
      <div className="flex flex-col gap-2">
        <h3 className="text-xs font-medium">Proven zones</h3>
        <Zones org={org} zones={verification.zones} gate={gate} />
      </div>
    </CardBody>
  );
}

/** How this organisation's domain claims are proven: its zone record and the zones it proved. */
export function DomainVerificationCard({ org }: { readonly org: string }) {
  const read = useCapability({ action: "network.read", targets: { scope: `org:${org}` } });
  const verification = useQuery({ ...orgDomainVerificationQuery(org), enabled: read.allowed });
  if (!read.allowed) return null;
  return (
    <Card>
      <CardHeader
        title="Domain verification"
        description="Prove a zone once and every hostname beneath it routes without its own TXT record."
      />
      <Loaded query={verification} className="m-4">
        {(loaded) => <Body org={org} verification={loaded} />}
      </Loaded>
    </Card>
  );
}
