import { ArrowRight } from "lucide-react";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useRetryDomain } from "../api/network.ts";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Time } from "../ui/Time.tsx";
import { addressRecords, domainRecords } from "./dns.ts";
import { DnsRecordList, useNodeAddresses } from "./DnsRecordList.tsx";
import { DomainDiagnostics } from "./DomainDiagnostics.tsx";
import { useRouteTargets } from "./DomainRouting.tsx";
import { type DomainFacts, domainNotice } from "./domains.ts";

type HttpDomain = Schemas["HttpDomain"];
type Unit = Schemas["Unit"];

function Paths({ unit, domain }: { readonly unit: Unit; readonly domain: HttpDomain }) {
  const { targets } = useRouteTargets(unit, domain, "linked");
  return (
    <ul className="flex flex-col gap-1">
      {domain.routes.map((route) => (
        <li key={route.path} className="flex flex-wrap items-center gap-x-2">
          <CopyableValue what="Path" text={route.path} />
          <ArrowRight aria-hidden className="size-3.5 text-muted-foreground" />
          <span className="font-mono">
            {targets.find((target) => target.value === route.portId)?.label ?? route.portId}
          </span>
          {route.stripPrefix ? <span className="text-muted-foreground">Strip prefix</span> : null}
        </li>
      ))}
    </ul>
  );
}

function ExpectedRecords({ domain }: { readonly domain: Schemas["Domain"] }) {
  const { node, addresses } = useNodeAddresses();
  const proof = domain.kind === "http" && domain.verification.verifiedAt === null;
  return (
    <div>
      <p className="font-medium">
        {proof ? "The TXT record proves ownership." : "Expected DNS records"}
      </p>
      <DnsRecordList
        node={node}
        records={
          proof ? domainRecords(domain, addresses) : addressRecords(domain.hostname, addresses)
        }
      />
    </div>
  );
}

function Retry({
  domain,
  write,
}: {
  readonly domain: Schemas["DirectDomain"];
  readonly write: Capability;
}) {
  const retry = useRetryDomain(domain.unitId);
  return (
    <>
      <GatedButton
        gate={write}
        className="self-start"
        size="xs"
        loading={retry.isPending}
        onClick={() => retry.mutate(domain.id)}
      >
        Retry
      </GatedButton>
      <ProblemBanner error={retry.error} />
    </>
  );
}

function Certificate({
  domain,
  facts,
}: {
  readonly domain: HttpDomain;
  readonly facts: DomainFacts;
}) {
  const cert = domain.certificate;
  const notice = domainNotice(domain, facts);
  return (
    <>
      {facts.warning !== null ? (
        <p className="text-warning">
          {facts.warning.detail === notice ? null : facts.warning.detail} DNS warning since{" "}
          <Time at={facts.warning.since} />
        </p>
      ) : null}
      {cert.reason !== null && cert.reason !== notice ? (
        <p className="text-destructive-foreground">{cert.reason}</p>
      ) : null}
      {cert.checkedAt !== null || cert.issuer !== null || cert.notAfter !== null ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
          {cert.issuer === null ? null : <span>Issued by {cert.issuer}</span>}
          {cert.notAfter === null ? null : (
            <span>
              Expiry <Time at={cert.notAfter} />
            </span>
          )}
          {cert.checkedAt === null ? null : (
            <span>
              TLS checked <Time at={cert.checkedAt} />
            </span>
          )}
        </div>
      ) : null}
    </>
  );
}

export function DomainDetails({
  unit,
  org,
  domain,
  facts,
  write,
}: {
  readonly unit: Unit;
  readonly org: string | undefined;
  readonly domain: Schemas["Domain"];
  readonly facts: DomainFacts;
  readonly write: Capability;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-lg border bg-background/50 p-3 text-xs wrap-anywhere max-md:rounded-none max-md:border-0 max-md:border-l-2 max-md:py-1 max-md:pr-0 max-md:[&_button]:min-h-9">
      {domain.kind === "direct" ? (
        <>
          <ExpectedRecords domain={domain} />
          {facts.retry ? <Retry domain={domain} write={write} /> : null}
        </>
      ) : (
        <>
          {domain.redirect !== null ? (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              Redirect {domain.redirect.status}
              <CopyableValue
                what="Redirect URL"
                text={domain.redirect.to}
                hint={domain.redirect.to}
                truncate
              />
              <span className="text-muted-foreground">
                {domain.redirect.preservePath
                  ? "Keeps the original path"
                  : "Replaces the original path"}
              </span>
            </div>
          ) : null}
          {domain.routes.length > 0 ? <Paths unit={unit} domain={domain} /> : null}
          <Certificate domain={domain} facts={facts} />
          {!domain.provisionDns ? <ExpectedRecords domain={domain} /> : null}
          <DomainDiagnostics
            unit={unit.id}
            org={org}
            domain={domain}
            manual={!domain.provisionDns}
            write={write}
          />
        </>
      )}
    </div>
  );
}
