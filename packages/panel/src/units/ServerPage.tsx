import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BookPlus, Clock3, MoreHorizontal, Pencil } from "lucide-react";
import { useState, type ReactNode } from "react";

import {
  ALLOWED,
  anyOf,
  type Capability,
  deniedBecause,
  useCapability,
} from "../api/capabilities.ts";
import { useProject, useUnit } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { fileRootsQuery } from "../api/files.ts";
import { deleted } from "../api/gone.ts";
import { ServerBackups } from "../backups/ServerBackups.tsx";
import { ConsoleTab } from "../console/ConsoleTab.tsx";
import { consoleOf } from "../console/interactive.ts";
import { FilesTab } from "../files/FilesTab.tsx";
import { folderAbove, linkSearchOf } from "../files/workspace.ts";
import { HistoryList } from "../history/HistoryList.tsx";
import { Gone } from "../navigation/Gone.tsx";
import {
  isBeneath,
  navigate,
  paths,
  SERVER_TABS,
  type ServerTab,
  useSearchParam,
} from "../navigation/router.ts";
import { metaOf, type Up } from "../navigation/routes.ts";
import { useShell } from "../navigation/shell.ts";
import { AccessTab } from "../org/AccessTab.tsx";
import { lookOf } from "../projects/look.ts";
import { Volumes } from "../projects/Volumes.tsx";
import { useSaveAsRecipe } from "../recipes/saveAsRecipe.ts";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Page } from "../ui/Page.tsx";
import { Pills } from "../ui/Pills.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { PendingFor, PendingHeader, ROUND } from "../ui/ScreenHeader.tsx";
import { SectionNav } from "../ui/SectionNav.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "../ui/shadcn/popover.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../ui/shadcn/select.tsx";
import { Time } from "../ui/Time.tsx";
import { Toolbar } from "../ui/Toolbar.tsx";
import { VariablesPanel } from "../variables/VariablesPanel.tsx";
import { AddressLine, addressStatus, primaryAddress, useAddressRead } from "./Addresses.tsx";
import { ImageAction } from "./ImageCard.tsx";
import { RANGES, type Range } from "./metrics.ts";
import { MobilePowerSheet } from "./MobilePowerSheet.tsx";
import { MobilePowerButton, MobileServerDock, ServerSwitch } from "./MobileServerChrome.tsx";
import { NetworkTab } from "./NetworkTab.tsx";
import { Overview } from "./Overview.tsx";
import { PowerControls, RestartReview } from "./PowerControls.tsx";
import { RenameServerDialog } from "./RenameServerDialog.tsx";
import { RestartNotice } from "./RestartNeeded.tsx";
import { RunsCard } from "./RunsCard.tsx";
import { RunsWhat } from "./RunsWhat.tsx";
import { SettingsTab } from "./SettingsTab.tsx";
import { isRunning, KindTile, StateBadge, StatePill } from "./UnitState.tsx";

type Unit = Schemas["Unit"];

const LABELS: Readonly<Record<ServerTab, string>> = {
  overview: "Overview",
  console: "Console",
  files: "Files",
  backups: "Backups",
  variables: "Variables",
  volumes: "Volumes",
  settings: "Settings",
  network: "Network",
  access: "Access",
  history: "Activity",
};

const shown = (gate: Capability) => gate.state !== "denied";

const OPEN: Capability = ALLOWED;

const configGate = (unit: Unit): Capability =>
  unit.config === null
    ? deniedBecause("You do not have permission to view this server's configuration.")
    : OPEN;

const useTabGates = (unit: Unit): Readonly<Record<ServerTab, Capability>> => {
  const config = configGate(unit);
  return {
    overview: OPEN,
    console: useCapability({ action: "console.read", targets: { unit: unit.id } }),
    files: anyOf(useCapability({ action: "files.read", targets: { unit: unit.id } }), config),
    // A volume is reached through every server that mounts it: the node lists what reaches.
    backups: useCapability({ action: "files.read", targets: { unit: unit.id } }),
    variables: config,
    volumes: config,
    settings: config,
    network: useCapability({ action: "network.read", targets: { scope: `unit:${unit.id}` } }),
    access: useCapability({ action: "member.list", targets: { scope: `unit:${unit.id}` } }),
    history: OPEN,
  };
};

interface TabProps {
  readonly org: string;
  readonly unit: Unit;
}

const TABS: Readonly<Record<Exclude<ServerTab, "overview">, (props: TabProps) => ReactNode>> = {
  console: ({ unit }) => <ConsoleTab key={unit.id} unit={unit} />,
  files: ({ unit }) => <FilesTab key={unit.id} unit={unit} />,
  backups: ({ org, unit }) => <ServerBackups org={org} unit={unit} />,
  variables: ({ unit }) => (
    <VariablesPanel
      key={unit.id}
      owner={{ kind: "unit", id: unit.id }}
      project={unit.projectId}
      recipe={
        unit.recipeId === null
          ? undefined
          : { id: unit.recipeId, revision: unit.config?.pinnedRecipeRevisionId ?? null }
      }
    />
  ),
  volumes: ({ org, unit }) => <Volumes org={org} project={unit.projectId} server={unit} />,
  settings: ({ org, unit }) => <SettingsTab key={unit.id} org={org} unit={unit} />,
  network: ({ unit }) => <NetworkTab key={unit.id} unit={unit} />,
  access: ({ org, unit }) => (
    <AccessTab target={{ kind: "unit", org, project: unit.projectId, unit: unit.id }} />
  ),
  history: ({ org, unit }) => (
    <HistoryList
      extra={{ label: "Runs", content: <RunsCard unit={unit.id} /> }}
      scope={`unit:${unit.id}`}
      units={new Map([[unit.id, { name: unit.name, org }]])}
      here={unit.id}
    />
  ),
};

function AddressesMenu({
  addresses,
  failure,
}: Pick<ReturnType<typeof useAddressRead>, "addresses" | "failure">) {
  if (addresses.length <= 1 && failure === null) return null;
  return (
    <Popover>
      <PopoverTrigger
        aria-label="All addresses"
        className="touch-target relative h-5 shrink-0 rounded-md border px-1.5 text-xs leading-none focus-ring hover:bg-muted pointer-coarse:ml-1"
      >
        {failure === null ? `+${addresses.length - 1}` : "Addresses"}
      </PopoverTrigger>
      <PopoverContent align="start" className="max-w-(--available-width) gap-0">
        <PopoverTitle className="border-b px-3 py-2">Addresses</PopoverTitle>
        {failure === null ? null : (
          <ProblemBanner
            className="m-2"
            title="Some addresses could not be loaded"
            error={failure.error}
            onRetry={failure.retry}
          />
        )}
        <ul className="divide-y overflow-y-auto">
          {addresses.map((each) => {
            const status = addressStatus(each);
            return (
              <li key={`${each.kind}:${each.text}`} className="flex flex-col px-3 py-2">
                <AddressLine address={each} />
                {status === null ? null : (
                  <span
                    data-touch-status=""
                    className="hidden pl-5 text-xs text-muted-foreground [@media(hover:none)]:block"
                  >
                    {status}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

function Subtitle({ unit, network }: { readonly unit: Unit; readonly network: boolean }) {
  const { addresses, loading, failure } = useAddressRead(unit, network);
  const address = loading ? undefined : primaryAddress(addresses);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3 text-xs">
      {loading ? (
        <span aria-hidden className="h-4 w-32 rounded-sm bg-muted" />
      ) : address === undefined && failure === null ? null : (
        <div className="flex max-w-full min-w-0 shrink items-center gap-2">
          {address === undefined ? null : <AddressLine address={address} />}
          {address?.certificate === "failed" ? (
            <span className="shrink-0 text-destructive-foreground">TLS failed</span>
          ) : null}
          <AddressesMenu addresses={addresses} failure={failure} />
        </div>
      )}
      <div
        className={cn(
          "flex min-w-0 flex-1 gap-2 overflow-hidden",
          (loading || address) && "max-sm:hidden",
        )}
      >
        <RunsWhat unit={unit} />
      </div>
    </div>
  );
}

function Age({ unit }: { readonly unit: Unit }) {
  if (isRunning(unit)) return null;
  const at = unit.runtime.observedAt;
  if (at === null) return null;
  return (
    <span className="flex items-center gap-1 text-xs font-normal tracking-normal text-muted-foreground">
      <Clock3 className="size-3.5" />
      Last seen <Time at={at} />
    </span>
  );
}

function TimeRange({
  value,
  onChange,
}: {
  readonly value: Range;
  readonly onChange: (next: Range) => void;
}) {
  const choices = Object.values(RANGES);
  return (
    <>
      <div className="hidden @5xl:flex">
        <Pills label="Time range" choices={choices} value={value} onChange={onChange} />
      </div>
      <div className="@5xl:hidden">
        <RangeSelect value={value} onChange={onChange} />
      </div>
    </>
  );
}

function RangeSelect({
  compact = false,
  value,
  onChange,
}: {
  readonly compact?: boolean;
  readonly value: Range;
  readonly onChange: (next: Range) => void;
}) {
  const choices = Object.values(RANGES);
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger
        aria-label="Time range"
        data-compact-control={compact ? "range" : undefined}
        className={
          compact
            ? "h-8 w-auto shrink-0 border-0 bg-transparent px-1.5 text-xs text-muted-foreground shadow-none hover:text-foreground dark:bg-transparent"
            : "w-17 text-xs desk:text-xs"
        }
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end">
        {choices.map((choice) => (
          <SelectItem key={choice.value} value={choice.value}>
            {choice.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function MoreMenu({
  unit,
  onRename,
  round = false,
}: {
  readonly unit: Unit;
  readonly onRename: () => void;
  /** In a phone's header. */
  readonly round?: boolean;
}) {
  const rename = useCapability({ action: "unit.update", targets: { unit: unit.id } });
  const saveAsRecipe = useSaveAsRecipe(unit.id);
  if (!rename.allowed && !saveAsRecipe.allowed) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="outline"
            size={round ? "icon" : "toolbar-icon"}
            className={round ? ROUND : "mx-0"}
            aria-label="More actions"
          />
        }
      >
        <MoreHorizontal />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-44">
        {rename.allowed ? (
          <DropdownMenuItem onClick={onRename}>
            <Pencil />
            Rename
          </DropdownMenuItem>
        ) : null}
        {saveAsRecipe.allowed ? (
          <DropdownMenuItem onClick={() => navigate(paths.newRecipe({ unit: unit.id }))}>
            <BookPlus />
            Save as recipe
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ServerPane({
  org,
  unit,
  tab,
  gates,
  range,
  setRange,
  mobile,
}: TabProps & {
  readonly tab: ServerTab;
  readonly gates: ReturnType<typeof useTabGates>;
  readonly range: Range;
  readonly setRange: (range: Range) => void;
  readonly mobile: boolean;
}) {
  if (tab === "overview")
    return (
      <div
        className={
          mobile
            ? "@container flex min-w-0 flex-1 flex-col"
            : "@container flex min-w-0 flex-col gap-3"
        }
      >
        {mobile ? (
          <div className="flex min-h-11 items-center justify-between gap-2 border-b px-4">
            <Subtitle unit={unit} network={gates.network.allowed} />
            <RangeSelect compact value={range} onChange={setRange} />
          </div>
        ) : null}
        <Overview
          org={org}
          unit={unit}
          range={range}
          consoleAllowed={gates.console.allowed}
          consolePending={gates.console.state === "checking"}
          backupsShown={shown(gates.backups)}
          backupsAllowed={gates.backups.allowed}
          settingsShown={shown(gates.settings)}
          mobile={mobile}
        />
      </div>
    );
  if (shown(gates[tab]))
    return (
      <div
        className={
          !mobile
            ? "contents"
            : tab === "console" || tab === "files"
              ? "flex h-0 min-h-0 grow flex-col"
              : "@container flex min-w-0 flex-1 flex-col gap-2"
        }
      >
        {TABS[tab]({ org, unit })}
      </div>
    );
  return (
    <EmptyState icon="lock" title="You do not have access to this section">
      {gates[tab].reason}
    </EmptyState>
  );
}

type PowerPanel = "sheet" | "review" | null;

/** Kept above both shells' menus, so a change of shell keeps an open dialog and its draft. */
function ServerDialogs({
  unit,
  mobile,
  power,
  setPower,
  renaming,
  setRenaming,
}: {
  readonly unit: Unit;
  readonly mobile: boolean;
  readonly power: PowerPanel;
  readonly setPower: (panel: PowerPanel) => void;
  readonly renaming: boolean;
  readonly setRenaming: (renaming: boolean) => void;
}) {
  return (
    <>
      {mobile || power === "sheet" ? (
        <MobilePowerSheet
          unit={unit}
          open={power === "sheet"}
          onOpenChange={(open) => setPower(open ? "sheet" : null)}
        />
      ) : null}
      {power === "review" ? <RestartReview unit={unit} onClose={() => setPower(null)} /> : null}
      {renaming ? <RenameServerDialog unit={unit} onClose={() => setRenaming(false)} /> : null}
    </>
  );
}

/** The project, or the folder that holds what Files shows. */
const useUp = (org: string, unit: Unit, tab: ServerTab, project: string | undefined): Up => {
  // Files reads the volumes itself, and says so when it can't. Until then Up leads to the project.
  const roots = useQuery({ ...fileRootsQuery(unit.id), enabled: false }).data;
  const link = { path: useSearchParam("path"), file: useSearchParam("file") };
  const folder = tab === "files" && roots ? folderAbove(roots.mounts, link) : null;
  if (folder === null)
    return { to: paths.project(org, unit.projectId), label: project ?? "project" };
  const files = paths.server(org, unit.id, "files");
  const to = `${files}${linkSearchOf({ path: folder, folder: true })}`;
  // The first volume has a short address too. Go back to the one that was used.
  const short = folder === roots?.mounts[0]?.target && !isBeneath(to);
  return { to: short ? files : to, label: folder };
};

function ServerView({
  org,
  unit,
  tab: asked,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly tab: ServerTab;
}) {
  const mobile = useShell() === "phone";
  const gates = useTabGates(unit);
  const [range, setRange] = useState<Range>("1h");
  // Backups used to live under Volumes: links there from people who only see backups land on them.
  const tab =
    asked === "volumes" && !shown(gates.volumes) && shown(gates.backups) ? "backups" : asked;
  const project = useProject(org, unit.projectId).data?.project;
  const consoleOpen = tab === "console" && shown(gates.console);
  const [powerPanel, setPowerPanel] = useState<PowerPanel>(null);
  const [renaming, setRenaming] = useState(false);
  const openPower = () => setPowerPanel(mobile ? "sheet" : "review");
  const composer = consoleOpen && consoleOf(unit).canType;
  const items = SERVER_TABS.filter((id) => shown(gates[id])).map((id) => ({
    id,
    label: id === "console" ? consoleOf(unit).label : LABELS[id],
    to: paths.server(org, unit.id, id),
  }));
  return (
    <Page
      up={useUp(org, unit, tab, project?.name)}
      width={tab === "console" || tab === "files" ? "full" : "content"}
      phone={{
        title: <ServerSwitch unit={unit} />,
        artwork: project === undefined ? null : { id: project.id, look: lookOf(project) },
        meta: (
          <>
            <StatePill unit={unit} size="row" />
            <span className="truncate">{project?.name}</span>
          </>
        ),
        actions: (
          <>
            <MobilePowerButton unit={unit} header onOpen={openPower} />
            <MoreMenu unit={unit} onRename={() => setRenaming(true)} round />
          </>
        ),
      }}
      nav={
        <SectionNav
          label="Server sections"
          items={items}
          value={tab}
          aside={
            tab === "overview" && !mobile ? <TimeRange value={range} onChange={setRange} /> : null
          }
        />
      }
      footer={
        composer ? null : (
          <MobileServerDock
            unit={unit}
            consoleAllowed={!consoleOpen && shown(gates.console)}
            onConsole={() => navigate(paths.server(org, unit.id, "console"), { replace: true })}
            onPower={openPower}
          />
        )
      }
      headerClassName="gap-2.5 @max-[48rem]/page:flex-col @max-[48rem]/page:items-start"
      icon={<KindTile unit={unit} size="lg" />}
      title={
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {unit.name}
          <StateBadge unit={unit} tooltip />
          <Age unit={unit} />
        </span>
      }
      description={<Subtitle unit={unit} network={gates.network.allowed} />}
      actions={
        <div role="group" aria-label="Server actions">
          <Toolbar className="gap-2">
            <ImageAction unit={unit} />
            <PowerControls unit={unit} onReview={openPower} />
            <MoreMenu unit={unit} onRename={() => setRenaming(true)} />
          </Toolbar>
        </div>
      }
    >
      <RestartNotice unit={unit} mobile={mobile} onReview={openPower} />
      <ServerPane
        key={tab}
        org={org}
        unit={unit}
        tab={tab}
        gates={gates}
        range={range}
        setRange={setRange}
        mobile={mobile}
      />
      <ServerDialogs
        unit={unit}
        mobile={mobile}
        power={powerPanel}
        setPower={setPowerPanel}
        renaming={renaming}
        setRenaming={setRenaming}
      />
    </Page>
  );
}

export function ServerPage({
  org,
  unit,
  tab,
}: {
  readonly org: string;
  readonly unit: string;
  readonly tab: ServerTab;
}) {
  const client = useQueryClient();
  const snapshot = useUnit(unit);
  const last = snapshot.data?.unit;
  const { parent } = metaOf({ page: "server", org, unit, tab });
  const gone = (
    <>
      <PendingHeader label="Server" up={parent} />
      <Gone
        what="Server"
        name={last?.name}
        back={
          last === undefined
            ? { to: paths.home(org), label: "Go home" }
            : { to: paths.project(org, last.projectId), label: "Go to project" }
        }
      />
    </>
  );
  // Short-circuit when this client deleted the server so the page renders Gone instead of loading forever.
  if (deleted(client, unit)) return gone;
  return (
    <>
      <PendingFor query={snapshot} label="Server" up={parent} />
      <Loaded query={snapshot} gone={gone} className="m-8 phone:m-4">
        {({ unit: loaded }) => <ServerView org={org} unit={loaded} tab={tab} />}
      </Loaded>
    </>
  );
}
