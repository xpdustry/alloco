import { useState } from "react";

import { type Capability, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useCheckDomain, useSkipVerification } from "../api/network.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Time } from "../ui/Time.tsx";
import { DnsRecordList } from "./DnsRecordList.tsx";
import {
  calloutsOf,
  type DiagnosticRow,
  diagnosticsOf,
  methodOf,
  resolverOf,
} from "./domainCheck.ts";

type HttpDomain = Schemas["HttpDomain"];

function Records({ rows }: { readonly rows: ReadonlyArray<DiagnosticRow> }) {
  return (
    <table className="w-full table-fixed text-xs @max-xl:block @max-xl:[&>tbody]:block">
      <thead className="text-left text-muted-foreground @max-xl:sr-only">
        <tr>
          <th scope="col" className="w-14 py-1 font-normal">
            Type
          </th>
          <th scope="col" className="py-1 font-normal">
            Name
          </th>
          <th scope="col" className="py-1 font-normal">
            Expected
          </th>
          <th scope="col" className="py-1 font-normal">
            Found
          </th>
          <th scope="col" className="w-24 py-1 text-right font-normal">
            Result
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr
            key={row.key}
            className="border-t border-border/60 @max-xl:grid @max-xl:grid-cols-label-value @max-xl:items-center @max-xl:py-1 @max-xl:[&>td]:py-0.5"
          >
            <td className="py-1.5 font-mono text-muted-foreground">{row.type}</td>
            <td className="py-1.5 pr-2 wrap-anywhere @max-xl:col-span-2 @max-xl:pr-0">
              <span className="mr-2 text-muted-foreground @xl:hidden">Name</span>
              <CopyableValue what="DNS name" text={row.name} />
            </td>
            <td className="py-1.5 pr-2 wrap-anywhere @max-xl:col-span-2 @max-xl:pr-0">
              <span className="mr-2 text-muted-foreground @xl:hidden">Expected</span>
              <span className="font-mono">{row.expected}</span>
            </td>
            <td className="py-1.5 pr-2 wrap-anywhere @max-xl:col-span-2 @max-xl:pr-0">
              <span className="mr-2 text-muted-foreground @xl:hidden">Found</span>
              <span className="font-mono">{row.found}</span>
            </td>
            <td className="py-1.5 text-right @max-xl:col-start-2 @max-xl:row-start-1">
              <Badge tone={row.result.tone}>{row.result.label}</Badge>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function TxtRecord({ domain }: { readonly domain: HttpDomain }) {
  return (
    <div className="flex flex-col gap-1">
      <p className="text-xs font-medium">TXT record to add at your DNS provider</p>
      <DnsRecordList
        records={[
          { type: "TXT", name: domain.verification.name, value: domain.verification.value },
        ]}
      />
    </div>
  );
}

function SkipVerification({
  unit,
  org,
  domain,
}: {
  readonly unit: string;
  readonly org: string;
  readonly domain: HttpDomain;
}) {
  const gate = useCapability({ action: "org.setDomainVerification", targets: { org } });
  const skip = useSkipVerification(unit);
  const [asking, setAsking] = useState(false);
  if (!gate.allowed) return null;
  return (
    <>
      <Button size="sm" variant="ghost" className="self-end" onClick={() => setAsking(true)}>
        Skip verification…
      </Button>
      {asking ? (
        <ConfirmDialog
          title={`Verify ${domain.hostname} without proof?`}
          confirmLabel="Skip verification"
          pending={skip.isPending}
          error={skip.error}
          onClose={() => setAsking(false)}
          onConfirm={() => skip.mutate(domain.id, { onSuccess: () => setAsking(false) })}
        >
          This claim then counts as its organisation's without a TXT record, and routes once its DNS
          points here. It is recorded in Activity under your name.
        </ConfirmDialog>
      ) : null}
    </>
  );
}

/** Where an HTTP domain's ownership stands, what the latest DNS check found, and what to fix. */
export function DomainDiagnostics({
  unit,
  org,
  domain,
  manual,
  write,
}: {
  readonly unit: string;
  readonly org: string | undefined;
  readonly domain: HttpDomain;
  /** The records to add are already listed above: no TXT copy rows twice. */
  readonly manual: boolean;
  readonly write: Capability;
}) {
  const verified = domain.verification.verifiedAt !== null;
  const check = useCheckDomain(unit);
  const last = domain.lastCheck;
  const callouts = last === null ? [] : calloutsOf(last);
  const resolver = last === null ? null : resolverOf(last);
  const method = verified ? methodOf(domain.verification) : null;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <Badge tone={verified ? "success" : "warning"}>
          {verified ? "Verified" : "Not verified"}
        </Badge>
        {method === null ? null : <span>{method}</span>}
        {last === null ? (
          <span>Not checked yet</span>
        ) : (
          <span>
            Checked <Time at={last.checkedAt} />
          </span>
        )}
        {resolver === null ? null : (
          <span>
            Resolver <span className="font-mono">{resolver}</span>
          </span>
        )}
        <span className="ml-auto flex gap-1">
          <GatedButton
            gate={write}
            size="xs"
            loading={check.isPending}
            onClick={() => check.mutate(domain.id)}
          >
            <Icon name="refresh" />
            Check again
          </GatedButton>
        </span>
      </div>
      {callouts.map((callout) => (
        <p key={callout} role="status" className="flex gap-1.5 text-xs text-warning">
          <Icon name="alert" className="mt-px size-3.5 shrink-0" />
          {callout}
        </p>
      ))}
      {last !== null ? (
        <>
          <p className="text-xs break-words text-muted-foreground">{last.summary}</p>
          {last.checks.length > 0 ? <Records rows={diagnosticsOf(last)} /> : null}
        </>
      ) : null}
      {!verified && !manual ? <TxtRecord domain={domain} /> : null}
      <ProblemBanner error={check.error} />
      {!verified && org !== undefined ? (
        <SkipVerification unit={unit} org={org} domain={domain} />
      ) : null}
    </div>
  );
}
