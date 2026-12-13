import { useQuery } from "@tanstack/react-query";
import { useId, useState, type ReactNode } from "react";

import { useCapability, type Capability } from "../api/capabilities.ts";
import { orgQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { AddRangeDialog, usePublished } from "../org/PortRanges.tsx";
import { MAX_PORT, portOf } from "../org/ports.ts";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Field, Input } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Pills, type Choice } from "../ui/Pills.tsx";
import {
  allowedWords,
  carriesTcp,
  exposureOf,
  hostPortProblem,
  nextFreePort,
  portDraftProblem,
  protocolsOf,
  type Claim,
  type Exposure,
  type PortDraft,
  type ProtocolChoice,
} from "./portDraft.ts";
import { REMOVE_MARK } from "./rowFocus.ts";

type PortRange = Schemas["PortRange"];

export interface OrgPorts {
  readonly org: string;
  readonly ranges: ReadonlyArray<PortRange> | undefined;
  readonly claims: ReadonlyArray<Claim>;
  readonly ready: boolean;
  readonly addRange: Capability;
}

export const useOrgPorts = (org: string): OrgPorts => {
  const orgRead = useQuery(orgQuery(org));
  const published = usePublished(org);
  const addRange = useCapability({ action: "org.addPortRange", targets: { org } });
  return {
    org,
    ranges: orgRead.data?.organisation.portRanges,
    claims: published.claims,
    ready: !orgRead.isPending && (published.complete || published.failure !== null),
    addRange,
  };
};

const PROTOCOLS: ReadonlyArray<Choice<ProtocolChoice>> = [
  { value: "tcp", label: "TCP" },
  { value: "udp", label: "UDP" },
  { value: "both", label: "Both" },
];

const exposures = (protocol: ProtocolChoice): ReadonlyArray<Choice<Exposure>> => [
  { value: "private", label: "Private" },
  { value: "http", label: "Domain (HTTP)", disabled: !carriesTcp(protocol) },
  { value: "public", label: "Public port" },
];

function NoRanges({ ports }: { readonly ports: OrgPorts }) {
  const [adding, setAdding] = useState(false);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed px-3 py-2">
      <p className="text-xs text-muted-foreground">
        This organisation has no public port ranges yet.
      </p>
      <GatedButton gate={ports.addRange} size="sm" onClick={() => setAdding(true)}>
        <Icon name="plus" />
        Add port range
      </GatedButton>
      {adding ? <AddRangeDialog org={ports.org} onClose={() => setAdding(false)} /> : null}
    </div>
  );
}

function PublicPort({
  value,
  ports,
  claims,
  onChange,
}: {
  readonly value: PortDraft;
  readonly ports: OrgPorts;
  readonly claims: ReadonlyArray<Claim>;
  readonly onChange: (value: PortDraft) => void;
}) {
  const ranges = ports.ranges ?? [];
  if (ports.ranges !== undefined && ranges.length === 0) return <NoRanges ports={ports} />;
  const protocols = protocolsOf(value.protocol);
  const free = nextFreePort(ranges, protocols, claims, portOf(value.host));
  const problem = value.host === "" ? null : hostPortProblem(value.host, protocols, ranges, claims);
  return (
    <Field
      label="Public port"
      error={problem}
      hint={
        ports.ranges === undefined ? "Loading allowed ports…" : `Allowed: ${allowedWords(ranges)}`
      }
    >
      {(id, hint) => (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id={id}
            type="number"
            inputMode="numeric"
            min="1"
            max={MAX_PORT}
            placeholder={free === null ? "" : String(free)}
            className="w-28 font-mono"
            aria-describedby={hint}
            aria-invalid={problem !== null || undefined}
            value={value.host}
            onChange={(event) => onChange({ ...value, host: event.target.value })}
          />
          <Button
            size="sm"
            variant="outline"
            className="text-foreground"
            disabled={free === null || String(free) === value.host}
            onClick={() => onChange({ ...value, host: free === null ? value.host : String(free) })}
          >
            {free === null && ranges.length > 0 ? "No free ports" : "Pick free port"}
          </Button>
        </div>
      )}
    </Field>
  );
}

function Labeled({
  label,
  className,
  htmlFor,
  children,
}: {
  readonly label: string;
  readonly className?: string;
  readonly htmlFor?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <label htmlFor={htmlFor} className="text-xs text-muted-foreground">
        {label}
      </label>
      {children}
    </div>
  );
}

export function PortFields({
  value,
  ports,
  claims,
  onChange,
  onRemove,
}: {
  readonly value: PortDraft;
  readonly ports: OrgPorts;
  readonly claims: ReadonlyArray<Claim>;
  readonly onChange: (value: PortDraft) => void;
  readonly onRemove?: () => void;
}) {
  const id = useId();
  const exposure = exposureOf(value);
  const containerProblem =
    value.container === "" ? null : portDraftProblem({ ...value, exposure: "private" }, [], []);
  return (
    <div className="flex flex-col gap-2">
      <div
        className={
          onRemove
            ? "flex flex-wrap items-end gap-x-2 gap-y-3 @max-sm/form:grid @max-sm/form:grid-cols-new-port @xl/form:gap-x-4 @max-[19rem]/form:[&_button]:px-1 @[19rem]/form:@max-xl/form:[&_button]:px-1.5 pointer-coarse:[&_button]:min-h-9 pointer-coarse:[&_input]:h-10"
            : "flex flex-wrap items-end gap-x-4 gap-y-3"
        }
      >
        <Labeled label="Container port" htmlFor={id}>
          <Input
            id={id}
            data-autofocus={onRemove === undefined || undefined}
            type="number"
            inputMode="numeric"
            min="1"
            max={MAX_PORT}
            placeholder="8080"
            className="w-24 font-mono @max-xl/form:w-20 @max-[19rem]/form:w-19"
            aria-describedby={containerProblem === null ? undefined : `${id}-error`}
            aria-invalid={containerProblem !== null || undefined}
            value={value.container}
            onChange={(event) => onChange({ ...value, container: event.target.value })}
          />
        </Labeled>
        <Labeled label="Protocol">
          <Pills
            label="Protocol"
            value={value.protocol}
            choices={PROTOCOLS}
            onChange={(protocol) => onChange({ ...value, protocol })}
          />
        </Labeled>
        <Labeled label="Exposure" className="@max-sm/form:col-span-full @max-sm/form:row-start-2">
          <Pills
            label="Exposure"
            value={exposure}
            choices={exposures(value.protocol)}
            onChange={(next) => onChange({ ...value, exposure: next })}
          />
        </Labeled>
        {onRemove === undefined ? null : (
          <Button
            size="icon-sm"
            variant="ghost"
            className="ml-auto text-muted-foreground hover:text-destructive @max-sm/form:col-start-3 @max-sm/form:row-start-1 @max-[19rem]/form:-mx-1 pointer-coarse:size-9"
            aria-label={
              portOf(value.container) === null ? "Remove port" : `Remove port ${value.container}`
            }
            {...REMOVE_MARK}
            onClick={onRemove}
          >
            <Icon name="trash" />
          </Button>
        )}
      </div>
      {containerProblem === null ? null : (
        <p id={`${id}-error`} role="alert" className="text-xs text-destructive">
          {containerProblem}
        </p>
      )}
      {exposure === "public" ? (
        <PublicPort value={value} ports={ports} claims={claims} onChange={onChange} />
      ) : null}
    </div>
  );
}
