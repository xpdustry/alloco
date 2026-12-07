import { Collapsible } from "@base-ui/react/collapsible";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import type { Schemas } from "../api/client.ts";
import {
  gatewayQuery,
  nodeHealthQuery,
  nodeIdentityQuery,
  observedAt,
  useReconcileGateway,
  useRecheckHealth,
  useSetPanelHostname,
} from "../api/node.ts";
import { systemStatusQuery } from "../api/system.ts";
import { Button } from "../ui/Button.tsx";
import { Card, CardBody, CardHeader, Detail } from "../ui/Card.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { StatusDot } from "../ui/StatusDot.tsx";
import { Time } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";

type Check = Schemas["NodeHealthCheck"];

const STATUS = {
  degraded: { icon: "alert", className: "text-warning", word: "Using fallback" },
  report: { icon: "info", className: "text-info-foreground", word: "Needs attention" },
  pass: { icon: "check", className: "text-success", word: "Passed" },
  unknown: { icon: "history", className: "text-muted-foreground", word: "Needs recheck" },
} as const satisfies Record<
  Schemas["HealthStatus"],
  { readonly icon: IconName; readonly className: string; readonly word: string }
>;

function StatusIcon({ status }: { readonly status: Schemas["HealthStatus"] }) {
  const view = STATUS[status];
  return (
    <Tooltip content={view.word} className="mt-0.5 shrink-0">
      <span role="img" aria-label={view.word}>
        <Icon name={view.icon} className={view.className} />
      </span>
    </Tooltip>
  );
}

function Fix({ fix }: { readonly fix: string | null }) {
  if (fix === null) return null;
  return (
    <Collapsible.Root className="mt-1">
      <Collapsible.Trigger className="group/fix -ml-1.5 inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-muted-foreground transition-colors outline-none select-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-panel-open:text-foreground">
        <Icon
          name="chevronRight"
          className="size-3.5 transition-transform duration-200 group-data-panel-open/fix:rotate-90 motion-reduce:transition-none"
        />
        How to fix
      </Collapsible.Trigger>
      <Collapsible.Panel className="collapsible-panel">
        <p className="mt-1.5 rounded-md border border-border/60 bg-muted/40 px-3 py-2.5 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
          {fix}
        </p>
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

function Observed({ check }: { readonly check: Check }) {
  return (
    <span className="text-xs font-normal text-muted-foreground">
      Observed <Time at={observedAt(check)} />
    </span>
  );
}

function Problem({ check }: { readonly check: Check }) {
  return (
    <li className="flex gap-3 px-4 py-3.5">
      <StatusIcon status={check.status} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="flex flex-wrap items-baseline gap-x-2 text-sm font-medium">
          {check.title}
          <Observed check={check} />
        </p>
        <p className="text-sm text-muted-foreground">{check.found}</p>
        <p className="text-sm">{check.effect}</p>
        <Fix fix={check.fix} />
      </div>
    </li>
  );
}

const passedWords = (passed: number, problems: number) => {
  if (problems > 0) {
    return passed === 1 ? "1 other check passed" : `${passed} other checks passed`;
  }
  return passed === 1 ? "1 check passed" : `All ${passed} checks passed`;
};

function Passed({
  passed,
  problems,
}: {
  readonly passed: ReadonlyArray<Check>;
  readonly problems: number;
}) {
  if (passed.length === 0) return null;
  return (
    <li>
      <Collapsible.Root>
        <Collapsible.Trigger className="group/ok flex w-full items-center gap-3 px-4 py-3 text-left text-sm transition-colors outline-none hover:bg-accent/40 focus-visible:bg-accent/40">
          <Icon name="check" className="text-success-foreground" />
          <span className="mr-auto tabular-nums">{passedWords(passed.length, problems)}</span>
          <Icon
            name="chevronDown"
            className="text-muted-foreground transition-transform duration-200 group-data-panel-open/ok:rotate-180 motion-reduce:transition-none"
          />
        </Collapsible.Trigger>
        <Collapsible.Panel
          render={<ul />}
          className="collapsible-panel divide-y divide-border/60 border-t border-border/60"
        >
          {passed.map((check) => (
            <li
              key={check.id}
              className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2.5 pr-4 pl-11 text-sm"
            >
              <span className="w-40 shrink-0">{check.title}</span>
              <span className="min-w-0 flex-1 text-muted-foreground">{check.found}</span>
              <Observed check={check} />
            </li>
          ))}
        </Collapsible.Panel>
      </Collapsible.Root>
    </li>
  );
}

function Health({ report }: { readonly report: Schemas["NodeHealthReport"] }) {
  const recheck = useRecheckHealth();
  const problems = report.checks.filter((check) => check.status !== "pass");
  const passed = report.checks.filter((check) => check.status === "pass");
  const ranAt = report.checks.map(observedAt).sort().at(0);
  return (
    <Card>
      <div className="flex min-h-14 flex-wrap items-center gap-2 border-b px-4 py-3">
        <h2 className="mr-auto text-sm font-medium">Health</h2>
        <span className="text-xs text-muted-foreground">
          {ranAt === undefined ? (
            "Not checked yet"
          ) : (
            <>
              Oldest result <Time at={ranAt} />
            </>
          )}
        </span>
        <Button
          size="xs"
          variant="outline"
          loading={recheck.isPending}
          onClick={() => recheck.mutate()}
        >
          <Icon name="restart" />
          Run checks
        </Button>
      </div>
      <ul className="divide-y divide-border/60">
        {problems.map((check) => (
          <Problem key={check.id} check={check} />
        ))}
        <Passed passed={passed} problems={problems.length} />
      </ul>
    </Card>
  );
}

/** Returns true when no gateway container exists and no config was ever applied (unconfigured Caddy, not an error). Resync clears appliedRevision but preserves lastAppliedAt so a vanished Caddy still reports failure. */
const detachedOf = (
  gateway: Schemas["GatewayStatus"],
  container: Schemas["GatewayContainer"] | undefined,
) =>
  container?.state === "unmanaged" &&
  gateway.lastAppliedAt === null &&
  (gateway.lastError === null || gateway.lastError.tag === "CaddyOffline");

const syncOf = (gateway: Schemas["GatewayStatus"], detached: boolean) => {
  if (detached) return { tone: "idle" as const, label: "Not connected" };
  const behind = gateway.desiredRevision !== gateway.appliedRevision;
  if (!behind) return { tone: "ok" as const, label: "In sync" };
  return gateway.lastError === null
    ? { tone: "busy" as const, label: "Pushing" }
    : { tone: "danger" as const, label: "Push failed" };
};

function PanelHostname({ current }: { readonly current: string | null }) {
  const save = useSetPanelHostname();
  const [hostname, setHostname] = useState(current ?? "");
  const next = hostname.trim() === "" ? null : hostname.trim().toLowerCase();
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(next);
      }}
    >
      <Field
        label="Panel hostname"
        hint="Must not be claimed by a server. Leave blank to serve the panel on loopback only."
      >
        {(id, hint) => (
          <div className="flex gap-2">
            <Input
              id={id}
              className="font-mono"
              placeholder="panel.example.org"
              aria-describedby={hint}
              value={hostname}
              onChange={(event) => setHostname(event.target.value)}
            />
            <Button type="submit" loading={save.isPending} disabled={next === current}>
              Save
            </Button>
          </div>
        )}
      </Field>
      <ProblemBanner error={save.error} />
    </form>
  );
}

function Facts({
  gateway,
  detached,
}: {
  readonly gateway: Schemas["GatewayStatus"];
  readonly detached: boolean;
}) {
  const sync = syncOf(gateway, detached);
  return (
    <dl className="grid gap-4 sm:grid-cols-4">
      <Detail label="State">
        <span className="inline-flex items-center gap-1.5">
          <StatusDot tone={sync.tone} />
          {sync.label}
        </span>
      </Detail>
      <Detail label="Revision">
        {gateway.appliedRevision === null && gateway.desiredRevision === null
          ? "None"
          : `${gateway.appliedRevision ?? "None"} of ${gateway.desiredRevision ?? "None"}`}
      </Detail>
      <Detail label="Last applied">
        {gateway.lastAppliedAt === null ? "Never" : <Time at={gateway.lastAppliedAt} />}
      </Detail>
      <Detail label="Failed pushes">
        {detached ? <span className="text-muted-foreground">None</span> : gateway.failures}
      </Detail>
    </dl>
  );
}

const ERROR_TITLES: Readonly<Record<string, string>> = {
  CaddyOffline: "Gateway unreachable",
  CaddyRejected: "Gateway rejected the configuration",
  CaddyError: "Gateway error",
};

const sentence = (detail: string) => {
  const trimmed = detail.trim();
  if (trimmed === "") return trimmed;
  const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
};

function LastError({ error }: { readonly error: Schemas["GatewayStatus"]["lastError"] }) {
  if (error === null) return null;
  return (
    <div className="flex flex-col gap-0.5 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs">
      <p className="font-medium text-destructive-foreground">
        {ERROR_TITLES[error.tag] ?? "Gateway push failed"}
      </p>
      <p className="break-words">{sentence(error.detail)}</p>
      <p className="text-muted-foreground">
        <Time at={error.at} />
      </p>
    </div>
  );
}

function Detached() {
  return (
    <p className="flex gap-2 rounded-md border border-border/60 bg-muted/40 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
      <Icon name="info" className="mt-0.5 shrink-0" />
      <span>
        This node does not manage a Caddy container, and no external Caddy instance responded on the
        admin socket. Routes for servers and the panel will sync once a gateway is reachable.
      </span>
    </p>
  );
}

function Gateway({ gateway }: { readonly gateway: Schemas["GatewayStatus"] }) {
  const reconcile = useReconcileGateway();
  const container = useQuery(systemStatusQuery).data?.gateway.container;
  const detached = detachedOf(gateway, container);
  return (
    <Card>
      <CardHeader
        title="Gateway"
        description="Caddy continues serving its last valid configuration while an update is pending or fails."
        actions={
          <Button size="sm" loading={reconcile.isPending} onClick={() => reconcile.mutate()}>
            <Icon name="refresh" />
            Sync gateway
          </Button>
        }
      />
      <CardBody className="flex flex-col gap-5">
        <Facts gateway={gateway} detached={detached} />
        {detached ? <Detached /> : <LastError error={gateway.lastError} />}
        <PanelHostname key={gateway.panelHostname ?? ""} current={gateway.panelHostname} />
      </CardBody>
    </Card>
  );
}

function Identity({ node }: { readonly node: Schemas["NodeIdentity"] }) {
  return (
    <Card>
      <CardHeader
        title="Identity"
        description="Configured via the node's environment variables (ALLOCO_NODE_NAME and ALLOCO_NODE_ADDRESSES)."
      />
      <CardBody>
        <dl className="grid gap-4 sm:grid-cols-2">
          <Detail label="Node name" mono>
            {node.name}
          </Detail>
          <Detail label="Public addresses" mono={node.addresses.length > 0}>
            {node.addresses.length === 0 ? (
              <span className="text-muted-foreground">None configured</span>
            ) : (
              <span className="break-all whitespace-normal">{node.addresses.join(", ")}</span>
            )}
          </Detail>
        </dl>
      </CardBody>
    </Card>
  );
}

export function HealthTab() {
  const health = useQuery(nodeHealthQuery);
  const identity = useQuery(nodeIdentityQuery);
  const gateway = useQuery(gatewayQuery);
  return (
    <>
      <Loaded query={health}>{({ report }) => <Health report={report} />}</Loaded>
      <Loaded query={identity}>{({ node }) => <Identity node={node} />}</Loaded>
      <Loaded query={gateway}>{(status) => <Gateway gateway={status} />}</Loaded>
    </>
  );
}
