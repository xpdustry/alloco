import { useQuery } from "@tanstack/react-query";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import {
  gatewayQuery,
  nodeHealthQuery,
  nodeIdentityQuery,
  observedAt,
  useReconcileGateway,
  useRecheckHealth,
} from "../api/node.ts";
import { systemStatusQuery, systemUpdateQuery } from "../api/system.ts";
import { Link } from "../navigation/Link.tsx";
import { useHoldsOnNode } from "../navigation/me.ts";
import { paths } from "../navigation/router.ts";
import { Callout } from "../ui/Callout.tsx";
import { cn } from "../ui/cn.ts";
import { CopyValue } from "../ui/CopyValue.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { FieldRow, WideRow } from "../ui/FieldRow.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Group } from "../ui/Group.tsx";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { StatusDot } from "../ui/StatusDot.tsx";
import { Time } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { Capacity } from "./Capacity.tsx";
import { DnsResolvers } from "./DnsResolvers.tsx";
import { PanelHostname } from "./PanelHostname.tsx";

type Check = Schemas["NodeHealthCheck"];

const STATUS = {
  degraded: { icon: "alert", className: "text-warning-foreground", word: "Using fallback" },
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
    <Disclosure.Root className="mt-1">
      <Disclosure.Trigger className="group/fix touch-target -ml-1.5 inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-muted-foreground focus-ring transition-colors select-none hover:bg-accent hover:text-foreground data-panel-open:text-foreground pointer-coarse:h-11">
        <Icon
          name="chevronRight"
          className="size-3.5 transition-transform duration-200 ease-panel group-data-panel-open/fix:rotate-90 motion-reduce:transition-none"
        />
        How to fix
      </Disclosure.Trigger>
      <Disclosure.Panel>
        <p className="mt-1.5 border-l-2 border-border pl-3 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
          {fix}
        </p>
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}

function Observed({ check }: { readonly check: Check }) {
  return (
    <span className="text-xs font-normal text-muted-foreground">
      <span className="sr-only">Checked </span>
      <Time at={observedAt(check)} />
    </span>
  );
}

const UPDATE_LABELS: Readonly<Record<Schemas["SystemUpdateStage"], string>> = {
  running: "Updating to",
  rolling_back: "Rolling back the update to",
  awaiting_previous: "Restoring the release before",
  rolled_back: "Rolled back the update to",
  done: "Updated to",
};

const RESTART_LABELS: Readonly<Record<Schemas["SystemUpdateStage"], string>> = {
  running: "Restarting alloco",
  rolling_back: "Rolling back the restart",
  awaiting_previous: "Bringing alloco back as it ran before the restart",
  rolled_back: "Rolled back the restart",
  done: "Restarted alloco",
};

const updateLabel = (
  { needsRecovery }: Schemas["SystemUpdateStatus"],
  { kind, stage, targetVersion }: Schemas["SystemUpdateRecord"],
) =>
  kind === "restart"
    ? needsRecovery
      ? "Interrupted restart"
      : RESTART_LABELS[stage]
    : `${needsRecovery ? "Interrupted update to" : UPDATE_LABELS[stage]} ${targetVersion}`;

/** The health report is a snapshot. An update may have moved on, or stopped, since then. */
function UpdateCheck({ check }: { readonly check: Check }) {
  const update = useQuery(systemUpdateQuery);
  const status = update.data;
  if (!status || update.isError || !status.record) return <Problem check={check} />;
  const record = status.record;
  const settled = record.stage === "done" || record.stage === "rolled_back";
  const restart = record.kind === "restart";
  return (
    <li className="flex items-start gap-3 px-4 py-3">
      {status.needsRecovery ? (
        <Icon name="alert" className="mt-0.5 text-warning-foreground" />
      ) : (
        <StatusIcon status={record.stage === "done" ? "pass" : "report"} />
      )}
      <div className="min-w-0 flex-1 space-y-1 text-sm wrap-anywhere">
        <p className="flex flex-wrap items-baseline gap-x-2 font-medium">
          <span>{updateLabel(status, record)}</span>
          <Time at={record.updatedAt} className="text-xs font-normal text-muted-foreground" />
        </p>
        {settled ? null : (
          <p className="text-muted-foreground">
            Scheduled backups resume once the {restart ? "restart" : "update"} finishes or rolls
            back.
          </p>
        )}
        {record.failure ? <p className="text-destructive-foreground">{record.failure}</p> : null}
        <Link
          to={paths.node("system")}
          className="inline-flex min-h-7 items-center gap-1 rounded text-xs font-medium focus-ring hover:underline pointer-coarse:min-h-11"
        >
          {status.needsRecovery
            ? "View recovery steps"
            : restart
              ? "View node settings"
              : "View updates"}{" "}
          <Icon name="chevronRight" className="size-3.5" />
        </Link>
      </div>
    </li>
  );
}

function Problem({ check }: { readonly check: Check }) {
  return (
    <li className="flex gap-3 px-4 py-3 wrap-anywhere">
      <StatusIcon status={check.status} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="flex flex-wrap items-baseline justify-between gap-x-2 text-sm font-medium">
          {check.title}
          <Observed check={check} />
        </p>
        <p className="text-sm text-muted-foreground">{check.effect}</p>
        <p className="text-xs text-muted-foreground">{check.found}</p>
        <Fix fix={check.fix} />
      </div>
    </li>
  );
}

function CheckGroup({
  checks,
  label,
  unknown = false,
}: {
  readonly checks: ReadonlyArray<Check>;
  readonly label: string;
  readonly unknown?: boolean;
}) {
  if (checks.length === 0) return null;
  return (
    <li>
      <Disclosure.Root>
        <Disclosure.Trigger className="group/ok flex w-full items-center gap-3 px-4 py-3 text-left text-sm focus-ring-inset transition-colors hover:bg-accent/40 focus-visible:bg-accent/40">
          <StatusIcon status={unknown ? "unknown" : "pass"} />
          <span className="mr-auto tabular-nums">{label}</span>
          <Icon
            name="chevronDown"
            className="text-muted-foreground transition-transform duration-200 ease-panel group-data-panel-open/ok:rotate-180 motion-reduce:transition-none"
          />
        </Disclosure.Trigger>
        <Disclosure.Panel>
          <ul className="divide-y divide-border/60 border-t border-border/60">
            {checks.map((check) => (
              <li
                key={check.id}
                className="grid grid-cols-label-value items-baseline gap-x-3 gap-y-0.5 py-2.5 pr-4 pl-11 text-xs wrap-anywhere lg:grid-cols-6"
              >
                <span className="font-medium lg:col-span-2">{check.title}</span>
                <span className="min-w-0 text-muted-foreground max-lg:col-span-2 max-lg:row-start-2 lg:col-span-3">
                  {check.found}
                </span>
                <Observed check={check} />
                {unknown && check.fix ? (
                  <div className="col-span-full">
                    <Fix fix={check.fix} />
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </Disclosure.Panel>
      </Disclosure.Root>
    </li>
  );
}

const countChecks = (count: number) => (count === 1 ? "1 check" : `${count} checks`);

/** The answer first: whether anything is wrong, before what was checked. */
function Verdict({
  problems,
  unknown,
  passed,
  ranAt,
}: {
  readonly problems: number;
  readonly unknown: number;
  readonly passed: number;
  readonly ranAt: string | undefined;
}) {
  const [tone, icon, words] =
    problems > 0
      ? ([
          "warn",
          "alert",
          `${countChecks(problems)} ${problems === 1 ? "needs" : "need"} a look`,
        ] as const)
      : unknown > 0
        ? ([
            "idle",
            "history",
            `${countChecks(unknown)} ${unknown === 1 ? "is" : "are"} out of date`,
          ] as const)
        : passed === 0
          ? (["idle", "history", "Not checked yet"] as const)
          : (["ok", "check", "Everything is fine"] as const);
  return (
    <div className="flex items-center gap-3 px-4 py-3.5">
      <span
        aria-hidden
        className={cn(
          "grid size-9 shrink-0 place-items-center rounded-lg [&_svg]:size-5",
          tone === "warn" && "bg-warning-surface text-warning-foreground",
          tone === "ok" && "bg-success/12 text-success-foreground",
          tone === "idle" && "bg-muted text-muted-foreground",
        )}
      >
        <Icon name={icon} />
      </span>
      <div className="min-w-0">
        <p className="text-base font-semibold">{words}</p>
        {ranAt === undefined ? null : (
          <p className="text-xs text-muted-foreground">
            {passed} of {problems + unknown + passed} passed, oldest result <Time at={ranAt} />
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * The report is a snapshot, and an update or a restart may have finished since: the last one's check
 * then passes, so the verdict, the counts and the lists all say the same.
 */
const upToDate = (
  checks: ReadonlyArray<Check>,
  update: Schemas["SystemUpdateStatus"] | undefined,
): ReadonlyArray<Check> => {
  const record = update?.record;
  if (!update || !record || record.stage !== "done" || update.needsRecovery) return checks;
  return checks.map((check) =>
    check.id === "last-update"
      ? { ...check, status: "pass", found: updateLabel(update, record) }
      : check,
  );
};

function Health({ report }: { readonly report: Schemas["NodeHealthReport"] }) {
  const update = useQuery(systemUpdateQuery);
  const checks = upToDate(report.checks, update.isError ? undefined : update.data);
  const problems = checks.filter(
    (check) => check.status === "report" || check.status === "degraded",
  );
  const unknown = checks.filter((check) => check.status === "unknown");
  const passed = checks.filter((check) => check.status === "pass");
  return (
    <>
      <Verdict
        problems={problems.length}
        unknown={unknown.length}
        passed={passed.length}
        ranAt={report.checks.map(observedAt).sort().at(0)}
      />
      <ul className="divide-y divide-border/60 border-t border-border/60 empty:hidden">
        {problems.map((check) =>
          check.id === "last-update" ? (
            <UpdateCheck key={check.id} check={check} />
          ) : (
            <Problem key={check.id} check={check} />
          ),
        )}
        <CheckGroup
          checks={unknown}
          label={`${countChecks(unknown.length)} to run again`}
          unknown
        />
        <CheckGroup checks={passed} label={`${countChecks(passed.length)} passed`} />
      </ul>
    </>
  );
}

function HealthGroup() {
  const health = useQuery(nodeHealthQuery);
  const recheck = useRecheckHealth();
  const gate = useCapability({ action: "node.settings.update", targets: {} });
  return (
    <Group
      icon="pulse"
      title="Health"
      actions={
        <GatedButton gate={gate} loading={recheck.isPending} onClick={() => recheck.mutate()}>
          <Icon name="restart" />
          Run checks
        </GatedButton>
      }
    >
      <Loaded query={health}>{({ report }) => <Health report={report} />}</Loaded>
    </Group>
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
  // A deaf or refusing gateway may still report the last revision it took as current.
  if (gateway.state === "unreachable") return { tone: "danger" as const, label: "Unreachable" };
  if (gateway.state === "rejected") return { tone: "danger" as const, label: "Rejected" };
  const behind = gateway.desiredRevision !== gateway.appliedRevision;
  if (!behind) return { tone: "ok" as const, label: "In sync" };
  return gateway.lastError === null
    ? { tone: "busy" as const, label: "Pushing" }
    : { tone: "danger" as const, label: "Push failed" };
};

function Facts({
  gateway,
  detached,
}: {
  readonly gateway: Schemas["GatewayStatus"];
  readonly detached: boolean;
}) {
  const sync = syncOf(gateway, detached);
  const behind =
    !detached &&
    gateway.desiredRevision !== null &&
    gateway.desiredRevision !== gateway.appliedRevision;
  return (
    <>
      <FieldRow
        label="State"
        description={
          gateway.lastAppliedAt === null ? (
            "No configuration applied yet."
          ) : (
            <>
              Revision {gateway.appliedRevision ?? "unknown"}, applied{" "}
              <Time at={gateway.lastAppliedAt} />
            </>
          )
        }
      >
        <span className="inline-flex items-center gap-1.5 text-sm">
          <StatusDot tone={sync.tone} />
          {sync.label}
        </span>
      </FieldRow>
      {behind ? (
        <FieldRow label="Waiting to apply" value={`Revision ${gateway.desiredRevision}`} />
      ) : null}
      {detached || gateway.failures === 0 ? null : (
        <FieldRow label="Failed pushes" value={gateway.failures} />
      )}
    </>
  );
}

/** The tags the gateway files its own failures under; any other failure reads as a failed push. */
type GatewayFailure = "CaddyOffline" | "CaddyRejected" | "CaddyError" | "GatewayNotOurs";

const ERROR_TITLES: Readonly<Record<GatewayFailure, string>> = {
  CaddyOffline: "Gateway unreachable",
  CaddyRejected: "Gateway rejected the configuration",
  CaddyError: "Gateway error",
  GatewayNotOurs: "Another installation's gateway answered",
};

const isGatewayFailure = (tag: string): tag is GatewayFailure => Object.hasOwn(ERROR_TITLES, tag);

const sentence = (detail: string) => {
  const trimmed = detail.trim();
  if (trimmed === "") return trimmed;
  const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
};

function LastError({ error }: { readonly error: Schemas["GatewayStatus"]["lastError"] }) {
  if (error === null) return null;
  return (
    <Callout
      tone="danger"
      title={isGatewayFailure(error.tag) ? ERROR_TITLES[error.tag] : "Gateway push failed"}
    >
      <p>{sentence(error.detail)}</p>
      <p className="text-xs text-muted-foreground">
        <Time at={error.at} />
      </p>
    </Callout>
  );
}

function Detached() {
  return (
    <Callout inline>
      This node does not manage a Caddy container, and no external Caddy instance responded on the
      admin socket. Routes for servers and the panel will sync once a gateway is reachable.
    </Callout>
  );
}

function Gateway({ gateway }: { readonly gateway: Schemas["GatewayStatus"] }) {
  const reconcile = useReconcileGateway();
  const gate = useCapability({ action: "gateway.reconcile", targets: {} });
  const container = useQuery(systemStatusQuery).data?.gateway.container;
  const manage = useHoldsOnNode("node.settings");
  const detached = detachedOf(gateway, container);
  return (
    <>
      <Group
        icon="gateway"
        title="Gateway"
        actions={
          <GatedButton gate={gate} loading={reconcile.isPending} onClick={() => reconcile.mutate()}>
            <Icon name="refresh" />
            Sync gateway
          </GatedButton>
        }
      >
        <Facts gateway={gateway} detached={detached} />
        {!detached && gateway.lastError === null ? null : (
          <WideRow>{detached ? <Detached /> : <LastError error={gateway.lastError} />}</WideRow>
        )}
        <Addresses />
      </Group>
      {manage ? <PanelHostname gateway={gateway} /> : null}
    </>
  );
}

function Addresses() {
  const identity = useQuery(nodeIdentityQuery);
  return (
    <Loaded query={identity}>
      {({ node }) => (
        <FieldRow label="Public addresses" description="Configured with ALLOCO_NODE_ADDRESSES.">
          {node.addresses.length === 0 ? (
            <span className="text-sm text-muted-foreground">None</span>
          ) : (
            <div className="flex min-w-0 flex-wrap justify-end gap-x-3 pointer-coarse:gap-y-5">
              {node.addresses.map((address) => (
                <CopyValue key={address} text={address} what="Public address" long="unfold" />
              ))}
            </div>
          )}
        </FieldRow>
      )}
    </Loaded>
  );
}

export function HealthTab() {
  const manage = useHoldsOnNode("node.settings");
  const gateway = useQuery({ ...gatewayQuery, enabled: manage });
  const system = useQuery(systemStatusQuery);
  return (
    <>
      <HealthGroup />
      <Capacity />
      {manage ? (
        <Loaded query={gateway}>{(status) => <Gateway gateway={status} />}</Loaded>
      ) : (
        <Loaded query={system}>{(status) => <Gateway gateway={status.gateway.config} />}</Loaded>
      )}
      <DnsResolvers />
    </>
  );
}
