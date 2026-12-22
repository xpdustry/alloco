import { Bytes, Retention } from "@alloco/contract/pure";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  Archive,
  Clock,
  HardDrive,
  KeyRound,
  OctagonX,
  Play,
  ShieldX,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { useAcknowledgeAlert, useResolveAlert } from "../api/alerts.ts";
import { useCapability } from "../api/capabilities.ts";
import { unitQuery, unitRunsQuery, usePower } from "../api/catalog.ts";
import { operationQuery } from "../api/operations.ts";
import { backupsQuery } from "../api/storage.ts";
import { navigate, paths } from "../navigation/router.ts";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.tsx";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "../ui/shadcn/accordion.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { formatRelative, Time, useNow } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { outOfMemory } from "../units/runs.ts";
import {
  type Fault,
  type FaultGroup,
  type FaultKind,
  GROUP_LABELS,
  grouped,
  startedWithout,
  whatOf,
} from "./faults.ts";

const GROUP_ICONS: Readonly<Record<FaultGroup, LucideIcon>> = {
  halted: OctagonX,
  failed: OctagonX,
  tokens: KeyRound,
  full: HardDrive,
  timeout: Clock,
};

const TILES: Readonly<Record<FaultKind, { readonly icon: LucideIcon; readonly label: string }>> = {
  oom: { icon: OctagonX, label: "Halted" },
  crash: { icon: OctagonX, label: "Halted" },
  backup: { icon: Archive, label: "Backup failed" },
  certificate: { icon: ShieldX, label: "Certificate failed" },
  volume: { icon: HardDrive, label: "Volume nearly full" },
  timeout: { icon: Clock, label: "Soft timeout" },
  expiring: { icon: KeyRound, label: "API token expiring" },
  expired: { icon: KeyRound, label: "API token expired" },
  operation: { icon: TriangleAlert, label: "Needs attention" },
};

const times = (count: number) => (count === 1 ? "once" : count === 2 ? "twice" : `${count} times`);

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

const countOf = (fault: Fault) => {
  const crashes = fault.alert?.detail["crashes"];
  return typeof crashes === "number" ? crashes : (fault.alert?.occurrences ?? 1);
};

/** A crash loop reads as out of memory once its drawer opens and the latest runs say so. */
const useKind = (fault: Fault, open: boolean): FaultKind => {
  const runs = useInfiniteQuery({
    ...unitRunsQuery(fault.unit ?? ""),
    enabled: open && fault.kind === "crash" && fault.unit !== null,
  }).data?.pages[0]?.runs;
  return fault.kind === "crash" && runs !== undefined && outOfMemory(runs) ? "oom" : fault.kind;
};

interface Act {
  readonly onNavigate: () => void;
}

function OpenButton({
  to,
  label,
  onNavigate,
  children = "Open",
}: Act & { readonly to: string; readonly label: string; readonly children?: ReactNode }) {
  return (
    <Button
      size="xs"
      aria-label={label}
      onClick={() => {
        onNavigate();
        navigate(to);
      }}
    >
      {children}
    </Button>
  );
}

function ChangeMemory({ org, unit, name, onNavigate }: Act & DrawerUnit) {
  const edit = useCapability({ action: "config.write", targets: { scope: `unit:${unit}` } });
  if (!edit.allowed)
    return (
      <OpenButton to={paths.server(org, unit)} label={`Open ${name}`} onNavigate={onNavigate} />
    );
  return (
    <OpenButton
      to={paths.server(org, unit, "settings")}
      label={`Change memory for ${name}`}
      onNavigate={onNavigate}
    >
      <Icon name="memory" />
      Change memory
    </OpenButton>
  );
}

function StartUnit({ org, unit, name, onNavigate }: Act & DrawerUnit) {
  const gate = useCapability({ action: "power.start", targets: { unit } });
  const start = usePower(unit, "start");
  if (!gate.allowed)
    return (
      <OpenButton to={paths.server(org, unit)} label={`Open ${name}`} onNavigate={onNavigate} />
    );
  return (
    <Button
      size="xs"
      aria-label={`Start ${name}`}
      disabled={start.isPending}
      onClick={() => start.mutate()}
    >
      <Play />
      Start
    </Button>
  );
}

interface DrawerUnit {
  readonly org: string;
  readonly unit: string;
  readonly name: string;
}

/** Acknowledge, or Resolve once acknowledged; nothing for whoever may only read the alert. */
function Settle({ alert }: { readonly alert: NonNullable<Fault["alert"]> }) {
  const { scope } = alert;
  const gate = useCapability(
    scope === "node"
      ? { action: "node.alerts.update", targets: { resource: alert.id } }
      : scope.startsWith("person:")
        ? { action: "alert.updateOwn", targets: { resource: alert.id } }
        : { action: "alert.update", targets: { scope, resource: alert.id } },
  );
  const acknowledge = useAcknowledgeAlert();
  const resolve = useResolveAlert();
  if (alert.acknowledgedAt !== null) {
    return (
      <>
        <span className="inline-flex h-6 items-center px-1 text-xs text-muted-foreground">
          Acknowledged
        </span>
        {gate.allowed ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={resolve.isPending}
            onClick={() => resolve.mutate(alert.id)}
          >
            Resolve
          </Button>
        ) : null}
      </>
    );
  }
  if (!gate.allowed) return null;
  return (
    <Button
      size="xs"
      variant="ghost"
      disabled={acknowledge.isPending}
      onClick={() => acknowledge.mutate(alert.id)}
    >
      Acknowledge
    </Button>
  );
}

function OomText({ fault }: { readonly fault: Fault }) {
  const limit = useQuery({ ...unitQuery(fault.unit ?? ""), enabled: fault.unit !== null }).data
    ?.unit.limits.memoryMiB;
  const size = limit === undefined ? "its" : `its ${Bytes.format(limit * Bytes.MiB)}`;
  return (
    <>
      Hit {size} memory limit {times(countOf(fault))}. Auto-restart is paused.
    </>
  );
}

function CrashText({ fault }: { readonly fault: Fault }) {
  const runs = useInfiniteQuery({
    ...unitRunsQuery(fault.unit ?? ""),
    enabled: fault.unit !== null,
  }).data?.pages[0]?.runs;
  const code = runs?.find((run) => run.exitedAt !== null)?.exitCode ?? null;
  const count = times(countOf(fault));
  return code === null ? (
    <>Crashed {count}. Auto-restart is paused.</>
  ) : (
    <>
      Exited with code {code} {count}. Auto-restart is paused.
    </>
  );
}

const BACKUP_KINDS: Readonly<Record<string, string>> = {
  scheduled: "Scheduled backup",
  manual: "Manual backup",
};

function BackupText({ fault }: { readonly fault: Fault }) {
  const alert = fault.alert;
  const operation = text(alert?.detail["operation"]);
  const volume = alert?.subject.replace(/^volume:/u, "") ?? null;
  const op = useQuery({
    ...operationQuery(operation ?? ""),
    enabled: operation !== null,
    retry: false,
  });
  const reason = op.data?.operation.error;
  const canListBackups = useCapability(
    volume === null ? null : { action: "backup.list", targets: { volume } },
  );
  const backups = useQuery({
    ...backupsQuery(fault.project ?? ""),
    enabled: fault.project !== null && canListBackups.allowed,
  }).data?.backups;
  const now = useNow();
  const good = backups
    ?.filter(
      (backup) =>
        backup.volume.id === volume &&
        backup.state === "done" &&
        !Retention.isTransfer(backup.kind),
    )
    .map((backup) => backup.finishedAt ?? backup.createdAt)
    .toSorted()
    .at(-1);
  const what = BACKUP_KINDS[text(alert?.detail["kind"]) ?? ""] ?? "Backup";
  return (
    <>
      {reason !== undefined && reason !== null
        ? `${what} failed (${reason}).`
        : op.isError
          ? `${what} failed (operation details expired).`
          : `${what} failed.`}
      {backups === undefined
        ? null
        : ` Last good backup: ${good === undefined ? "none" : formatRelative(good, now)}.`}
    </>
  );
}

function CertificateText({ fault }: { readonly fault: Fault }) {
  const reason =
    text(fault.alert?.detail["reason"]) ?? fault.alert?.summary.replace(/\.+$/u, "") ?? null;
  return <>{reason === null ? "" : `${reason}. `}Check DNS records and retry.</>;
}

function TimeoutText({ fault }: { readonly fault: Fault }) {
  const alert = fault.alert;
  const who = alert === null ? "a dependency" : startedWithout(alert);
  const count = alert?.detail["dependencies"];
  const many = typeof count === "number" && count > 1;
  return (
    <>
      {who} {many ? "were" : "was"} not ready in time, so {fault.subject} started anyway. Clears
      automatically once {many ? "they are" : `${who} is`} ready.
    </>
  );
}

function TokenText({ fault }: { readonly fault: Fault }) {
  const until = text(fault.alert?.detail["expiresAt"]);
  if (fault.kind === "expired") {
    return (
      <>
        Expired{until === null ? "" : " "}
        {until === null ? null : <Time at={until} />}. Whatever used it can no longer sign in: mint
        another and revoke this one.
      </>
    );
  }
  return (
    <>
      Expires{until === null ? " soon" : " "}
      {until === null ? null : <Time at={until} />}. Extend it, or mint another and revoke this one.
    </>
  );
}

function Explanation({ fault, kind }: { readonly fault: Fault; readonly kind: FaultKind }) {
  switch (kind) {
    case "oom":
      return <OomText fault={fault} />;
    case "crash":
      return <CrashText fault={fault} />;
    case "backup":
      return <BackupText fault={fault} />;
    case "certificate":
      return <CertificateText fault={fault} />;
    case "volume":
      return (
        <>
          Close to its disk or file limit. Once it is full, servers using it can fail to save or
          stop. Delete files or raise the limit, and this clears within a few minutes.
        </>
      );
    case "timeout":
      return <TimeoutText fault={fault} />;
    case "expiring":
    case "expired":
      return <TokenText fault={fault} />;
    case "operation":
      return <>{fault.operation?.error ?? "Stopped part-way and needs a decision."}</>;
  }
}

const certificateTarget = (org: string, fault: Fault) =>
  fault.unit !== null
    ? paths.server(org, fault.unit, "network")
    : fault.project === null
      ? null
      : paths.project(org, fault.project, "network");

const operationTarget = (org: string, fault: Fault) =>
  fault.unit !== null
    ? paths.server(org, fault.unit, "history")
    : fault.project === null
      ? paths.history(org)
      : paths.project(org, fault.project, "history");

/** Where a fault's Open button leads: the page that holds what it is about. */
const targetOf = (org: string, fault: Fault, kind: FaultKind): string | null => {
  switch (kind) {
    case "backup":
    case "volume":
      return fault.project === null ? null : paths.project(org, fault.project, "volumes");
    case "certificate":
      return certificateTarget(org, fault);
    case "operation":
      return operationTarget(org, fault);
    case "expiring":
    case "expired": {
      const token = text(fault.alert?.detail["tokenId"]);
      return token === null ? null : paths.token(token);
    }
    case "crash":
    case "oom":
    case "timeout":
      return fault.unit === null ? null : paths.server(org, fault.unit);
  }
};

function Primary({
  org,
  fault,
  kind,
  onNavigate,
}: Act & { readonly org: string; readonly fault: Fault; readonly kind: FaultKind }) {
  const unit = fault.unit;
  if ((kind === "oom" || kind === "crash") && unit !== null) {
    const Action = kind === "oom" ? ChangeMemory : StartUnit;
    return <Action org={org} unit={unit} name={fault.subject} onNavigate={onNavigate} />;
  }
  const to = targetOf(org, fault, kind);
  if (to === null) return null;
  return (
    <OpenButton to={to} label={`Open ${fault.subject}`} onNavigate={onNavigate}>
      {kind === "expiring" ? "Extend" : "Open"}
    </OpenButton>
  );
}

function Drawer({
  org,
  fault,
  kind,
  onNavigate,
}: Act & { readonly org: string; readonly fault: Fault; readonly kind: FaultKind }) {
  return (
    <>
      <p className="text-xs/relaxed text-pretty wrap-anywhere text-foreground/80">
        <Explanation fault={fault} kind={kind} />
      </p>
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <Primary org={org} fault={fault} kind={kind} onNavigate={onNavigate} />
        {fault.alert === null ? null : <Settle alert={fault.alert} />}
      </div>
    </>
  );
}

const TONES: Readonly<Record<FaultGroup, string>> = {
  halted: "bg-destructive/15 text-destructive-foreground",
  failed: "bg-destructive/15 text-destructive-foreground",
  tokens: "bg-warning/15 text-warning",
  full: "bg-warning/15 text-warning",
  timeout: "bg-warning/15 text-warning",
};

function FaultRow({
  org,
  fault,
  open,
  onNavigate,
}: Act & { readonly org: string; readonly fault: Fault; readonly open: boolean }) {
  const kind = useKind(fault, open);
  const now = useNow();
  const tile = TILES[kind];
  const Glyph = tile.icon;
  const what = whatOf({ ...fault, kind });
  return (
    <AccordionItem
      value={fault.key}
      className="border-border transition-colors not-last:border-b-0 not-first-of-type:border-t data-open:bg-foreground/2.5"
    >
      <AccordionTrigger className="min-h-13 min-w-0 px-3 py-2">
        <span
          role="img"
          aria-label={tile.label}
          className={cn(
            "flex size-8 shrink-0 items-center justify-center rounded-md [&_svg]:size-4",
            TONES[fault.group],
          )}
        >
          <Glyph aria-hidden />
        </span>
        <Tooltip content={`${fault.subject} ${what}`} className="min-w-0 flex-1 overflow-hidden">
          <span className="flex min-w-0 flex-1 flex-col gap-px">
            <span className="truncate">
              <span className={cn("font-medium", fault.mono && "font-mono")}>{fault.subject}</span>{" "}
              <span>{what}</span>
            </span>
            {fault.place === null ? null : (
              <span className="truncate font-mono text-xs text-muted-foreground/70">
                {fault.place}
              </span>
            )}
          </span>
        </Tooltip>
        <time
          dateTime={fault.at}
          className="shrink-0 text-xs whitespace-nowrap text-muted-foreground/70 tabular-nums"
        >
          {formatRelative(fault.at, now)}
        </time>
      </AccordionTrigger>
      <AccordionContent className="pr-3 pb-3 pl-13.5">
        <Drawer org={org} fault={fault} kind={kind} onNavigate={onNavigate} />
      </AccordionContent>
    </AccordionItem>
  );
}

/**
 * The bell's faults as accordion rows, grouped most severe first. A collapsed row is one button;
 * its drawer holds the reason and the actions.
 */
export function AlertList({
  org,
  faults,
  onNavigate,
}: Act & { readonly org: string; readonly faults: ReadonlyArray<Fault> }) {
  const [openKeys, setOpenKeys] = useState<ReadonlyArray<unknown>>([]);
  return (
    <Accordion value={[...openKeys]} onValueChange={setOpenKeys}>
      {grouped(faults).map(({ group, rows }) => {
        const Glyph = GROUP_ICONS[group];
        return (
          <section key={group} aria-label={GROUP_LABELS[group]}>
            <h4 className="flex items-center gap-1.5 px-3 pt-2 pb-0.5 text-2xs font-medium tracking-wide text-muted-foreground/70">
              <Glyph aria-hidden className="size-3" />
              {GROUP_LABELS[group]}
            </h4>
            {rows.map((fault) => (
              <FaultRow
                key={fault.key}
                org={org}
                fault={fault}
                open={openKeys.includes(fault.key)}
                onNavigate={onNavigate}
              />
            ))}
          </section>
        );
      })}
    </Accordion>
  );
}
