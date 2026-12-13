import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  Archive,
  ArrowLeftRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CodeXml,
  Folder,
  Globe,
  HardDrive,
  Pencil,
  Power,
  Settings,
  Terminal,
  Users,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";

import { useCapability, type Capability } from "../api/capabilities.ts";
import { projectQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { interactive } from "../console/LogView.tsx";
import { Link } from "../navigation/Link.tsx";
import { paths, type ServerTab } from "../navigation/router.ts";
import { useServerJump } from "../navigation/ServerJump.tsx";
import { cn } from "../ui/cn.ts";
import { ScreenHeading } from "../ui/Page.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { MobilePowerSheet } from "./MobilePowerSheet.tsx";
import { usePowerLock } from "./PowerControls.tsx";
import { RenameServerDialog } from "./RenameServerDialog.tsx";
import { StatePill } from "./UnitState.tsx";

type Unit = Schemas["Unit"];

export type PrimaryMobileTab = "overview" | "console" | "files" | "more";
export type SecondaryServerTab = Exclude<ServerTab, "overview" | "console" | "files">;

interface SecondaryItem {
  readonly id: SecondaryServerTab;
  readonly label: string;
  readonly icon: LucideIcon;
}

const SECONDARY_ITEMS: ReadonlyArray<SecondaryItem> = [
  { id: "backups", label: "Backups", icon: Archive },
  { id: "variables", label: "Variables", icon: CodeXml },
  { id: "volumes", label: "Volumes", icon: HardDrive },
  { id: "settings", label: "Settings", icon: Settings },
  { id: "network", label: "Network", icon: Globe },
  { id: "access", label: "Access", icon: Users },
  { id: "history", label: "Activity", icon: Activity },
];

const SECONDARY_SET: ReadonlySet<ServerTab> = new Set(SECONDARY_ITEMS.map((item) => item.id));

export const isSecondaryServerTab = (tab: ServerTab): tab is SecondaryServerTab =>
  SECONDARY_SET.has(tab);

const shown = (gate: Capability) => gate.state !== "denied";

const useProjectName = (projectId: string) => useQuery(projectQuery(projectId)).data?.project.name;

export function MobileServerHeader({
  org,
  unit,
  tab,
  moreOpen,
  gates,
  onSelectPrimary,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly tab: ServerTab;
  readonly moreOpen: boolean;
  readonly gates: Readonly<Record<ServerTab, Capability>>;
  readonly onSelectPrimary: (next: PrimaryMobileTab) => void;
}) {
  const jump = useServerJump();
  const projectName = useProjectName(unit.projectId);
  const rename = useCapability({ action: "unit.update", targets: { unit: unit.id } });
  const hasMore = rename.allowed || SECONDARY_ITEMS.some((item) => shown(gates[item.id]));
  const consoleLabel = interactive(unit) ? "Console" : "Logs";
  const tabs: ReadonlyArray<{ readonly id: PrimaryMobileTab; readonly label: string }> = [
    { id: "overview", label: "Overview" },
    ...(shown(gates.console) ? [{ id: "console" as const, label: consoleLabel }] : []),
    ...(shown(gates.files) ? [{ id: "files" as const, label: "Files" }] : []),
    ...(hasMore ? [{ id: "more" as const, label: "More" }] : []),
  ];
  const activePrimary: PrimaryMobileTab = moreOpen || isSecondaryServerTab(tab) ? "more" : tab;

  return (
    <header className="@container/header sticky top-0 z-20 shrink-0 bg-background/95 backdrop-blur">
      <div className="flex min-h-13 items-center gap-1 pt-1 pr-3.5 pl-1.5">
        <Link
          to={paths.home(org)}
          aria-label="Back to fleet"
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground focus-ring hover:text-foreground active:bg-accent"
        >
          <ChevronLeft className="size-5" aria-hidden />
        </Link>
        <ScreenHeading className="min-w-0 flex-1">
          <button
            type="button"
            onClick={jump}
            aria-haspopup="dialog"
            aria-label={`Switch server, ${unit.name}`}
            className="flex max-w-full min-w-0 flex-col items-start rounded-md py-1 pr-1 text-left focus-ring active:bg-accent/50"
          >
            {projectName === undefined ? null : (
              <span className="max-w-full truncate text-xs leading-4 font-normal text-muted-foreground">
                {projectName}
              </span>
            )}
            <span className="flex max-w-full min-w-0 items-center gap-1 text-base leading-5 font-heading tracking-heading text-foreground">
              <span className="truncate">{unit.name}</span>
              <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </span>
          </button>
        </ScreenHeading>
        {tab === "console" && !moreOpen ? (
          <MobilePowerButton unit={unit} status />
        ) : (
          <StatePill unit={unit} />
        )}
      </div>
      <nav aria-label="Server sections" className="flex gap-1 border-b border-border px-2.5">
        {tabs.map((item) => {
          const active = activePrimary === item.id;
          return (
            <button
              key={item.id}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => onSelectPrimary(item.id)}
              className={cn(
                "relative flex min-h-11 min-w-0 flex-1 items-center justify-center px-1 text-xs font-medium whitespace-nowrap focus-ring-inset transition-colors @[340px]/header:text-sm",
                active
                  ? "text-foreground after:absolute after:inset-x-1.5 after:-bottom-px after:h-0.5 after:bg-brand"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span className="truncate">{item.label}</span>
            </button>
          );
        })}
      </nav>
    </header>
  );
}

export function MobileSectionBar({
  label,
  onAllSections,
}: {
  readonly label: string;
  readonly onAllSections: () => void;
}) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-2 border-b border-border px-4 py-1.5">
      <h2 className="truncate text-sm font-semibold text-foreground">{label}</h2>
      <button
        type="button"
        onClick={onAllSections}
        className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-md px-1 text-xs font-medium text-muted-foreground focus-ring hover:text-foreground"
      >
        All sections
        <ChevronRight className="size-3.5" aria-hidden />
      </button>
    </div>
  );
}

export function MobileMorePane({
  org,
  unit,
  currentTab,
  gates,
  onSelectTab,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly currentTab: ServerTab;
  readonly gates: Readonly<Record<ServerTab, Capability>>;
  readonly onSelectTab: (next: SecondaryServerTab) => void;
}) {
  const rename = useCapability({ action: "unit.update", targets: { unit: unit.id } });
  const projectName = useProjectName(unit.projectId);
  const [renaming, setRenaming] = useState(false);
  const permitted = SECONDARY_ITEMS.filter((item) => shown(gates[item.id]));

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <ul
        aria-label="More server sections"
        className="divide-y divide-border border-b border-border"
      >
        {permitted.map((item) => {
          const Glyph = item.icon;
          const active = currentTab === item.id;
          return (
            <li key={item.id}>
              <button
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => onSelectTab(item.id)}
                className="flex min-h-13 w-full items-center gap-3 px-4 py-3 text-left text-sm font-medium text-foreground focus-ring-inset active:bg-accent"
              >
                <Glyph className="size-4.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {active ? (
                  <Check className="size-4 shrink-0 text-brand" aria-hidden />
                ) : (
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                )}
              </button>
            </li>
          );
        })}
      </ul>
      <div className="divide-y divide-border border-b border-border">
        {rename.allowed ? (
          <button
            type="button"
            onClick={() => setRenaming(true)}
            className="flex min-h-13 w-full items-center gap-3 px-4 py-3 text-left text-sm font-medium text-foreground focus-ring-inset active:bg-accent"
          >
            <Pencil className="size-4.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 truncate">Rename server</span>
          </button>
        ) : null}
        {projectName === undefined ? null : (
          <Link
            to={paths.project(org, unit.projectId)}
            className="flex min-h-13 w-full items-center gap-3 px-4 py-3 text-sm font-medium text-muted-foreground focus-ring-inset hover:text-foreground active:bg-accent"
          >
            <Folder className="size-4.5 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{projectName}</span>
            <ChevronRight className="size-4 shrink-0" aria-hidden />
          </Link>
        )}
      </div>
      {renaming ? <RenameServerDialog unit={unit} onClose={() => setRenaming(false)} /> : null}
    </div>
  );
}

function MobilePowerButton({
  unit,
  status = false,
}: {
  readonly unit: Unit;
  readonly status?: boolean;
}) {
  const [powerOpen, setPowerOpen] = useState(false);
  const busy = usePowerLock(unit.id) !== undefined;
  return (
    <>
      {status ? (
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label={`Power actions, ${unit.name}`}
          onClick={() => setPowerOpen(true)}
          className="flex h-11 shrink-0 items-center gap-1 rounded-lg focus-ring"
        >
          <StatePill unit={unit} />
          <Power aria-hidden className="size-4 text-muted-foreground" />
        </button>
      ) : (
        <button
          type="button"
          onClick={() => setPowerOpen(true)}
          aria-label="Power actions"
          aria-haspopup="dialog"
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-secondary text-foreground focus-ring hover:bg-accent active:bg-accent"
        >
          {busy ? <Spinner className="size-4.5" /> : <Power className="size-5" aria-hidden />}
        </button>
      )}
      <MobilePowerSheet unit={unit} open={powerOpen} onOpenChange={setPowerOpen} />
    </>
  );
}

export function MobileServerDock({
  unit,
  consoleAllowed,
  onConsole,
}: {
  readonly unit: Unit;
  readonly consoleAllowed: boolean;
  readonly onConsole: () => void;
}) {
  const jump = useServerJump();

  const consoleLabel = interactive(unit) ? "Console" : "Logs";

  return (
    <>
      <div
        role="region"
        aria-label="Server actions"
        className="sticky bottom-0 z-20 flex shrink-0 items-center gap-2 border-t border-border bg-card/95 px-3 pt-2 mobile-dock backdrop-blur"
      >
        <button
          type="button"
          onClick={jump}
          aria-haspopup="dialog"
          className="flex h-11 min-w-0 flex-1 items-center justify-center gap-2 rounded-xl bg-secondary px-4 text-sm font-medium text-foreground focus-ring hover:bg-accent active:bg-accent"
        >
          <ArrowLeftRight className="size-4.5 shrink-0" aria-hidden />
          <span>Switch</span>
        </button>
        {consoleAllowed ? (
          <button
            type="button"
            onClick={onConsole}
            aria-label={consoleLabel}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-secondary text-foreground focus-ring hover:bg-accent active:bg-accent"
          >
            <Terminal className="size-5" aria-hidden />
          </button>
        ) : null}
        <MobilePowerButton unit={unit} />
      </div>
    </>
  );
}
