import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { type Capability, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import {
  orgDomainVerificationQuery,
  useRevokeProvenZone,
  useSetOrgDomainVerification,
} from "../api/network.ts";
import { usePinned } from "../api/seen.ts";
import { Badge } from "../ui/Badge.tsx";
import { Card, CardBody, CardHeader } from "../ui/Card.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyButton } from "../ui/CopyButton.tsx";
import { Field, Textarea } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Pills } from "../ui/Pills.tsx";
import { Time } from "../ui/Time.tsx";

type Verification = Schemas["OrgDomainVerification"];
type Lift = "all" | "listed";

const LIFTS = [
  { value: "all", label: "Whole organisation" },
  { value: "listed", label: "Listed names" },
] as const;

const hostnamesOf = (text: string) =>
  text
    .split(/[\s,]+/u)
    .map((each) => each.trim().toLowerCase())
    .filter(Boolean);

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

function LiftDialog({
  org,
  verification,
  onClose,
}: {
  readonly org: string;
  readonly verification: Verification;
  readonly onClose: () => void;
}) {
  const set = useSetOrgDomainVerification(org);
  const pinned = usePinned(verification);
  const [lift, setLift] = useState<Lift>(verification.exempt === "listed" ? "listed" : "all");
  const [names, setNames] = useState(verification.exemptHostnames.join("\n"));
  const hostnames = hostnamesOf(names);
  return (
    <ConfirmDialog
      title="Lift domain verification?"
      confirmLabel="Lift verification"
      pending={set.isPending}
      confirmDisabled={lift === "listed" && (hostnames.length === 0 || hostnames.length > 64)}
      error={set.error}
      onClose={onClose}
      onConfirm={() =>
        set.mutate(
          lift === "all"
            ? { revision: pinned.revision, exempt: "all" }
            : { revision: pinned.revision, exempt: "listed", exemptHostnames: hostnames },
          { onSuccess: onClose },
        )
      }
    >
      <span>
        Lifted claims route without a TXT record. A name another organisation holds, or a zone it
        proved, stays out of reach.
      </span>
      <Pills label="Lift for" value={lift} choices={LIFTS} onChange={setLift} />
      {lift === "listed" ? (
        <Field label="Hostnames" hint="One per line. Each covers itself and every name beneath it.">
          {(id, hint) => (
            <Textarea
              id={id}
              aria-describedby={hint}
              placeholder="example.com"
              value={names}
              onChange={(event) => setNames(event.target.value)}
            />
          )}
        </Field>
      ) : null}
    </ConfirmDialog>
  );
}

function RestoreDialog({
  org,
  verification,
  onClose,
}: {
  readonly org: string;
  readonly verification: Verification;
  readonly onClose: () => void;
}) {
  const set = useSetOrgDomainVerification(org);
  const pinned = usePinned(verification);
  return (
    <ConfirmDialog
      title="Require verification again?"
      confirmLabel="Require verification"
      pending={set.isPending}
      error={set.error}
      onClose={onClose}
      onConfirm={() =>
        set.mutate({ revision: pinned.revision, exempt: "none" }, { onSuccess: onClose })
      }
    >
      New claims need their TXT record again. Domains already verified keep their owner.
    </ConfirmDialog>
  );
}

function LiftStatus({ verification }: { readonly verification: Verification }) {
  if (verification.exempt === "none") {
    return <span className="text-xs text-muted-foreground">Every claim needs its proof.</span>;
  }
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <Badge tone="warning">
        {verification.exempt === "all" ? "Whole organisation lifted" : "Lifted for listed names"}
      </Badge>
      {verification.updatedAt === null ? null : (
        <span>
          Since <Time at={verification.updatedAt} />
        </span>
      )}
      {verification.exempt === "listed" ? (
        <span className="font-mono break-all">{verification.exemptHostnames.join(", ")}</span>
      ) : null}
    </span>
  );
}

type Asking = "lift" | "restore" | null;

function Lifted({
  org,
  verification,
}: {
  readonly org: string;
  readonly verification: Verification;
}) {
  const gate = useCapability({ action: "org.setDomainVerification", targets: { org } });
  const [asking, setAsking] = useState<Asking>(null);
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-xs font-medium">Lifted verification</h3>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <LiftStatus verification={verification} />
        {gate.state === "denied" ? null : (
          <span className="flex gap-2">
            {verification.exempt === "none" ? null : (
              <GatedButton gate={gate} size="sm" onClick={() => setAsking("restore")}>
                Require verification
              </GatedButton>
            )}
            <GatedButton gate={gate} size="sm" onClick={() => setAsking("lift")}>
              {verification.exempt === "none" ? "Lift verification…" : "Change lift…"}
            </GatedButton>
          </span>
        )}
      </div>
      {asking === "lift" ? (
        <LiftDialog org={org} verification={verification} onClose={() => setAsking(null)} />
      ) : null}
      {asking === "restore" ? (
        <RestoreDialog org={org} verification={verification} onClose={() => setAsking(null)} />
      ) : null}
    </div>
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
      <Lifted org={org} verification={verification} />
    </CardBody>
  );
}

/** How this organisation's domain claims are proven: its zones, and any lift a node admin granted. */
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
