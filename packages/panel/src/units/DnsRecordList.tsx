import { useQuery } from "@tanstack/react-query";

import { nodeIdentityQuery } from "../api/node.ts";
import { answered, remoteOf } from "../api/remote.ts";
import { CopyButton } from "../ui/CopyButton.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import type { DnsRecord } from "./dns.ts";

/** The node's public addresses, with what to say while they cannot be had. */
export const useNodeAddresses = () => {
  const node = remoteOf(useQuery(nodeIdentityQuery), (data) => data.node.addresses);
  return { node, addresses: answered(node) ? node.data : [] };
};

function Copyable({ text, what }: { readonly text: string; readonly what: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-0.5">
      <span className="min-w-0 break-all">{text}</span>
      <CopyButton text={text} what={what} />
    </span>
  );
}

function RecordLine({ record }: { readonly record: DnsRecord }) {
  const what = `${record.type} record`;
  return (
    <li className="flex items-start gap-x-3 py-1 font-mono text-xs">
      <span className="w-10 shrink-0 pt-1 text-muted-foreground">{record.type}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-x-3 sm:flex-row">
        <span className="min-w-0 sm:flex-1">
          <span className="sr-only">Name: </span>
          <Copyable text={record.name} what={`${what} name`} />
        </span>
        <span className="min-w-0 sm:flex-1">
          <span className="sr-only">Value: </span>
          <Copyable text={record.value} what={`${what} value`} />
        </span>
      </span>
    </li>
  );
}

/** The records to create at a DNS provider, each name and value copyable on its own. */
export function DnsRecordList({
  records,
  node,
}: {
  readonly records: ReadonlyArray<DnsRecord>;
  /** Node address lookup; omit for TXT-only lists that do not depend on public node IPs. */
  readonly node?: ReturnType<typeof useNodeAddresses>["node"];
}) {
  const pointed = records.some((record) => record.type === "A" || record.type === "AAAA");
  return (
    <div className="flex flex-col gap-1.5">
      {node?.state === "failed" ? (
        <ProblemBanner
          title="Could not load the node's address"
          hint="The A and AAAA records show once it loads."
          error={node.error}
          onRetry={node.retry}
        />
      ) : null}
      {node !== undefined && answered(node) && !pointed ? (
        <p className="text-xs text-warning">
          This node has no public address set yet, so there is nothing to point an A or AAAA record
          at. Ask the node's admin to set one.
        </p>
      ) : null}
      <div aria-hidden className="hidden gap-x-3 text-2xs text-muted-foreground sm:flex">
        <span className="w-10 shrink-0">Type</span>
        <span className="flex-1">Name</span>
        <span className="flex-1">Value</span>
      </div>
      <ul className="flex flex-col">
        {records.map((record) => (
          <RecordLine key={`${record.type} ${record.name}`} record={record} />
        ))}
      </ul>
    </div>
  );
}
