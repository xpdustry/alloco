import {
  Activity,
  Archive,
  ArrowLeftRight,
  BookPlus,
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
import { useProject } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { consoleOf } from "../console/interactive.ts";
import { Link } from "../navigation/Link.tsx";
import { MobileSections, MobileSectionList } from "../navigation/MobileSections.tsx";
import { paths, type ServerTab } from "../navigation/router.ts";
import { useServerJump } from "../navigation/ServerJump.tsx";
import { useSaveAsRecipe } from "../recipes/saveAsRecipe.ts";
import { cn } from "../ui/cn.ts";
import { ScreenHeading } from "../ui/Page.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { usePowerLock } from "./PowerControls.tsx";
import { RenameServerDialog } from "./RenameServerDialog.tsx";
import { restartLabel } from "./restart.ts";
import { RestartNotice } from "./RestartNeeded.tsx";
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

const isSecondaryServerTab = (tab: ServerTab): tab is SecondaryServerTab => SECONDARY_SET.has(tab);

const shown = (gate: Capability) => gate.state !== "denied";

const useProjectName = (org: string, project: string) =>
  useProject(org, project).data?.project.name;

export function MobileServerHeader({
  org,
  unit,
  tab,
  moreOpen,
  gates,
  onPower,
  onSelectPrimary,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly tab: ServerTab;
  readonly moreOpen: boolean;
  readonly gates: Readonly<Record<ServerTab, Capability>>;
  readonly onPower: (() => void) | undefined;
  readonly onSelectPrimary: (next: PrimaryMobileTab) => void;
}) {
  const jump = useServerJump();
  const projectName = useProjectName(org, unit.projectId);
  const rename = useCapability({ action: "unit.update", targets: { unit: unit.id } });
  const hasMore = rename.allowed || SECONDARY_ITEMS.some((item) => shown(gates[item.id]));
  const consoleLabel = consoleOf(unit).label;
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
        <StatePill unit={unit} />
        {onPower ? <MobilePowerButton unit={unit} header onOpen={onPower} /> : null}
      </div>
      <MobileSections
        label="Server sections"
        section={!moreOpen ? SECONDARY_ITEMS.find((item) => item.id === tab)?.label : undefined}
        items={tabs}
        value={activePrimary}
        onChange={onSelectPrimary}
      />
    </header>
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
  const saveAsRecipe = useSaveAsRecipe(unit.id);
  const projectName = useProjectName(org, unit.projectId);
  const [renaming, setRenaming] = useState(false);
  const permitted = SECONDARY_ITEMS.filter((item) => shown(gates[item.id]));

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <MobileSectionList
        label="More server sections"
        items={permitted}
        value={currentTab}
        onChange={onSelectTab}
      />
      <div className="divide-y divide-border border-b border-border">
        {rename.allowed ? (
          <button
            type="button"
            onClick={() => setRenaming(true)}
            className="flex min-h-13 w-full items-center gap-3 px-4 py-3 text-left text-sm font-medium text-foreground focus-ring-inset active:bg-accent"
          >
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted/60 text-muted-foreground">
              <Pencil className="size-4.5" aria-hidden />
            </span>
            <span className="min-w-0 flex-1 truncate">Rename server</span>
          </button>
        ) : null}
        {saveAsRecipe.allowed ? (
          <Link
            to={paths.newRecipe({ unit: unit.id })}
            className="flex min-h-13 w-full items-center gap-3 px-4 py-3 text-sm font-medium text-foreground focus-ring-inset active:bg-accent"
          >
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted/60 text-muted-foreground">
              <BookPlus className="size-4.5" aria-hidden />
            </span>
            <span className="min-w-0 flex-1 truncate">Save as recipe</span>
          </Link>
        ) : null}
        {projectName === undefined ? null : (
          <Link
            to={paths.project(org, unit.projectId)}
            className="flex min-h-13 w-full items-center gap-3 px-4 py-3 text-sm font-medium text-muted-foreground focus-ring-inset hover:text-foreground active:bg-accent"
          >
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted/60 text-muted-foreground">
              <Folder className="size-4.5" aria-hidden />
            </span>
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
  header = false,
  onOpen,
}: {
  readonly unit: Unit;
  readonly header?: boolean;
  readonly onOpen: () => void;
}) {
  const busy = usePowerLock(unit.id) !== undefined;
  const config = unit.config;
  const notice =
    header && config?.pendingRestart ? restartLabel(config.pendingRestartReasons) : null;
  const label = header ? `Power actions, ${unit.name}` : "Power actions";
  return (
    <button
      type="button"
      onClick={onOpen}
      data-compact-control={header ? "power" : undefined}
      aria-label={notice ? `${label}, ${notice}` : label}
      aria-haspopup="dialog"
      className={cn(
        "inline-flex shrink-0 items-center justify-center bg-secondary text-foreground focus-ring hover:bg-accent active:bg-accent",
        header ? "ml-2 size-8 rounded-full" : "size-11 rounded-xl",
        notice && "bg-warning/10 text-warning-foreground hover:bg-warning/15 active:bg-warning/20",
      )}
    >
      {busy ? (
        <Spinner className="size-4.5" />
      ) : (
        <Power className={header ? "size-4" : "size-5"} aria-hidden />
      )}
    </button>
  );
}

export function MobileServerDock({
  unit,
  consoleAllowed,
  onConsole,
  onPower,
}: {
  readonly unit: Unit;
  readonly consoleAllowed: boolean;
  readonly onConsole: () => void;
  readonly onPower: () => void;
}) {
  const jump = useServerJump();

  const consoleLabel = consoleOf(unit).label;

  return (
    <div className="sticky bottom-0 z-20 shrink-0 bg-background">
      <RestartNotice unit={unit} mobile onReview={onPower} />
      <div
        role="region"
        aria-label="Server actions"
        className="flex items-center gap-2 border-t border-border bg-card/95 px-3 mobile-dock backdrop-blur"
      >
        <button
          type="button"
          onClick={jump}
          aria-haspopup="dialog"
          className="flex h-11 min-w-0 flex-1 items-center justify-center gap-2 rounded-xl bg-secondary px-2 text-sm font-medium text-foreground focus-ring hover:bg-accent active:bg-accent"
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
        <MobilePowerButton unit={unit} onOpen={onPower} />
      </div>
    </div>
  );
}
