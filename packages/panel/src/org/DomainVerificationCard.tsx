import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { type Capability, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { orgDomainVerificationQuery, useRevokeProvenZone } from "../api/network.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { FieldRow } from "../ui/FieldRow.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { SettingsGroup } from "../ui/SettingsGroup.tsx";
import { Time } from "../ui/Time.tsx";

type Verification = Schemas["OrgDomainVerification"];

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
    return (
      <FieldRow
        label="Proven zones"
        value={<span className="text-muted-foreground">None yet</span>}
      />
    );
  }
  return (
    <>
      {zones.map((zone) => (
        <FieldRow
          key={zone.zone}
          label={<span className="font-mono text-xs break-all">{zone.zone}</span>}
          description={
            <>
              Proven <Time at={zone.verifiedAt} />
            </>
          }
        >
          {gate.state === "denied" ? null : (
            <GatedButton
              gate={gate}
              size="sm"
              variant="ghost"
              aria-label={`Revoke ${zone.zone}`}
              onClick={() => setAsking(zone.zone)}
            >
              Revoke
            </GatedButton>
          )}
        </FieldRow>
      ))}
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
    <>
      <FieldRow
        label="Record name"
        description="Publish this TXT record in the zone’s DNS settings."
      >
        <span className="font-mono text-xs">_alloco-verify.&lt;zone&gt;</span>
      </FieldRow>
      <FieldRow label="Record value">
        <CopyableValue text={verification.zoneRecordValue} what="TXT value" truncate />
      </FieldRow>
      <Zones org={org} zones={verification.zones} gate={gate} />
    </>
  );
}

/** How this organisation's domain claims are proven: its zone record and the zones it proved. */
export function DomainVerificationCard({ org }: { readonly org: string }) {
  const read = useCapability({ action: "network.read", targets: { scope: `org:${org}` } });
  const verification = useQuery({ ...orgDomainVerificationQuery(org), enabled: read.allowed });
  if (!read.allowed) return null;
  return (
    <SettingsGroup
      title="Domain verification"
      description="Verify a zone once to cover all its subdomains."
    >
      <Loaded query={verification} className="m-4">
        {(loaded) => <Body org={org} verification={loaded} />}
      </Loaded>
    </SettingsGroup>
  );
}
