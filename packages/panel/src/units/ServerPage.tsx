import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock3, MoreHorizontal, Pencil } from "lucide-react";
import { useState, type ReactNode } from "react";

import {
  ALLOWED,
  anyOf,
  type Capability,
  deniedBecause,
  useCapability,
} from "../api/capabilities.ts";
import { unitQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { deleted } from "../api/gone.ts";
import { ServerBackups } from "../backups/ServerBackups.tsx";
import { ConsoleTab } from "../console/ConsoleTab.tsx";
import { interactive } from "../console/LogView.tsx";
import { FilesTab } from "../files/FilesTab.tsx";
import { HistoryList } from "../history/HistoryList.tsx";
import { Gone } from "../navigation/Gone.tsx";
import { Link } from "../navigation/Link.tsx";
import {
  navigate,
  paths,
  SERVER_TABS,
  type ServerTab,
  useSearchParam,
} from "../navigation/router.ts";
import { AccessTab } from "../org/AccessTab.tsx";
import { allOf } from "../org/gates.ts";
import { Volumes } from "../projects/Volumes.tsx";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Page } from "../ui/Page.tsx";
import { Pills } from "../ui/Pills.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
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
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { Tabs, type TabItem } from "../ui/Tabs.tsx";
import { Duration, Time } from "../ui/Time.tsx";
import { VariablesPanel } from "../variables/VariablesPanel.tsx";
import {
  ADDRESS_WORD,
  AddressLine,
  primaryAddress,
  useAddressRead,
  type Address,
} from "./Addresses.tsx";
import { ImageAction } from "./ImageCard.tsx";
import { RANGES, type Range } from "./metrics.ts";
import {
  isSecondaryServerTab,
  MobileMorePane,
  MobileSectionBar,
  MobileServerDock,
  MobileServerHeader,
} from "./MobileServerChrome.tsx";
import { NetworkTab } from "./NetworkTab.tsx";
import { Overview } from "./Overview.tsx";
import { PowerControls } from "./PowerControls.tsx";
import { RenameServerDialog } from "./RenameServerDialog.tsx";
import { RestartBadge } from "./RestartNeeded.tsx";
import { RunsCard } from "./RunsCard.tsx";
import { RunsWhat } from "./RunsWhat.tsx";
import { SettingsTab } from "./SettingsTab.tsx";
import { isRunning, KindTile, StateBadge } from "./UnitState.tsx";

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
  // Volumes belong to the project: someone invited to one server cannot list them.
  const volumes = allOf([
    config,
    useCapability({ action: "config.read", targets: { scope: `project:${unit.projectId}` } }),
  ]);
  return {
    overview: OPEN,
    console: useCapability({ action: "console.read", targets: { unit: unit.id } }),
    files: anyOf(useCapability({ action: "files.read", targets: { unit: unit.id } }), config),
    backups: useCapability({
      action: "backup.list",
      targets: { scope: `project:${unit.projectId}` },
    }),
    variables: config,
    volumes,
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
  access: ({ org, unit }) => <AccessTab org={org} scope={`unit:${unit.id}`} />,
  history: ({ org, unit }) => (
    <HistoryList
      extra={{ label: "Runs", content: <RunsCard unit={unit.id} /> }}
      scope={`unit:${unit.id}`}
      units={new Map([[unit.id, { name: unit.name, org }]])}
      here={unit.id}
    />
  ),
};

const reachOf = (address: Address) => {
  if (address.certificate === "failed") return "Certificate failed";
  if (address.certificate === "waiting_for_dns") return "Waiting for DNS";
  if (address.certificate === "pending") return "Certificate pending";
  if (address.kind === "domain") return address.redirects ? "Redirect (HTTPS)" : "Public (HTTPS)";
  if (address.kind === "port") return `Public (${(address.protocol ?? "tcp").toUpperCase()})`;
  return ADDRESS_WORD.inside;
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
        className="h-6 shrink-0 rounded-md border px-1.5 text-xs focus-ring hover:bg-muted"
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
          {addresses.map((each) => (
            <li key={each.text} className="flex flex-col px-3 py-2">
              <AddressLine address={each} />
              <span className="pl-5 text-xs text-muted-foreground">{reachOf(each)}</span>
            </li>
          ))}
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
        <div className="flex max-w-full min-w-0 shrink items-center gap-1">
          {address === undefined ? null : <AddressLine address={address} />}
          {address?.certificate === "failed" ? (
            <span className="shrink-0 text-destructive-foreground">TLS failed</span>
          ) : address?.certificate === "pending" || address?.certificate === "waiting_for_dns" ? (
            <span className="text-warning-foreground">Pending</span>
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
  const running = isRunning(unit);
  const at = running ? unit.runtime.startedAt : unit.runtime.observedAt;
  if (at === null) return null;
  return (
    <span className="flex items-center gap-1 text-xs font-normal tracking-normal text-muted-foreground">
      <Clock3 className="size-3.5" />
      {running ? (
        <>
          <span className="sr-only">Uptime</span>
          <Duration since={at} />
        </>
      ) : (
        <>
          Last seen <Time at={at} />
        </>
      )}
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
        className={
          compact
            ? "h-10 w-auto shrink-0 border-0 bg-transparent px-1.5 text-xs text-muted-foreground shadow-none hover:text-foreground dark:bg-transparent"
            : "w-17 text-xs md:text-xs"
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

function MoreMenu({ unit }: { readonly unit: Unit }) {
  const rename = useCapability({ action: "unit.update", targets: { unit: unit.id } });
  const [renaming, setRenaming] = useState(false);
  if (!rename.allowed) return null;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="outline"
              size="icon-sm"
              className="max-sm:size-11 pointer-coarse:size-11"
              aria-label="More actions"
            />
          }
        >
          <MoreHorizontal />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-auto min-w-44">
          <DropdownMenuItem onClick={() => setRenaming(true)}>
            <Pencil />
            Rename
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {renaming ? <RenameServerDialog unit={unit} onClose={() => setRenaming(false)} /> : null}
    </>
  );
}

const useSectionNavigation = (org: string, id: string, tab: ServerTab, mobile: boolean) => {
  const moreOpen = useSearchParam("more") !== null && mobile;
  const openMore = () => navigate(paths.server(org, id, tab) + "?more");
  const select = (next: ServerTab | "more") => {
    if (next === "more") openMore();
    else if (moreOpen || next !== tab) navigate(paths.server(org, id, next));
  };
  return { moreOpen, openMore, select };
};

function ServerPane({
  org,
  unit,
  tab,
  gates,
  range,
  setRange,
  mobile,
  moreOpen,
  select,
}: TabProps & {
  readonly tab: ServerTab;
  readonly gates: ReturnType<typeof useTabGates>;
  readonly range: Range;
  readonly setRange: (range: Range) => void;
  readonly mobile: boolean;
  readonly moreOpen: boolean;
  readonly select: (next: ServerTab) => void;
}) {
  if (moreOpen)
    return (
      <MobileMorePane org={org} unit={unit} currentTab={tab} gates={gates} onSelectTab={select} />
    );
  if (tab === "overview")
    return (
      <div
        className={
          mobile
            ? "@container flex min-w-0 flex-1 flex-col"
            : "@container -mt-2 flex min-w-0 flex-col gap-3"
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
            : tab === "console"
              ? "flex h-0 min-h-0 grow flex-col"
              : "@container flex min-w-0 flex-1 flex-col gap-3 p-3"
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

function ServerView({
  org,
  unit,
  tab: asked,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly tab: ServerTab;
}) {
  const mobile = useIsMobile();
  const gates = useTabGates(unit);
  const [range, setRange] = useState<Range>("1h");
  // Backups used to live under Volumes: links there from people who only see backups land on them.
  const tab =
    asked === "volumes" && !shown(gates.volumes) && shown(gates.backups) ? "backups" : asked;
  const { moreOpen, openMore, select } = useSectionNavigation(org, unit.id, tab, mobile);
  const consoleOpen = !moreOpen && tab === "console" && shown(gates.console);
  const items: ReadonlyArray<TabItem<ServerTab>> = SERVER_TABS.filter((id) => shown(gates[id])).map(
    (id) => ({ id, label: id === "console" && !interactive(unit) ? "Logs" : LABELS[id] }),
  );
  return (
    <Page
      compactHeader={
        mobile ? (
          <MobileServerHeader
            org={org}
            unit={unit}
            tab={tab}
            moreOpen={moreOpen}
            gates={gates}
            onSelectPrimary={select}
          />
        ) : null
      }
      headerClassName="gap-2.5 sm:max-lg:flex-col sm:max-lg:items-start"
      icon={<KindTile unit={unit} size="lg" />}
      title={
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {unit.name}
          <StateBadge unit={unit} />
          <Age unit={unit} />
          <RestartBadge unit={unit} />
        </span>
      }
      description={<Subtitle unit={unit} network={gates.network.allowed} />}
      actions={
        <div
          role="group"
          aria-label="Server actions"
          className="flex min-w-0 items-center gap-2 max-sm:@container/actions max-sm:w-full max-sm:max-w-md max-sm:gap-1.5"
        >
          <div className="grid grow grid-flow-col gap-1.5 sm:gap-2 @max-xs/actions:[&_button]:text-xs @max-xs/actions:[&_svg]:size-3.5">
            <ImageAction unit={unit} />
            <PowerControls unit={unit} />
          </div>
          <MoreMenu unit={unit} />
        </div>
      }
    >
      {!mobile ? (
        <div className="@container -mt-2 flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <Tabs
              label="Server sections"
              items={items}
              value={tab}
              onChange={(next) => navigate(paths.server(org, unit.id, next))}
            />
          </div>
          {tab === "overview" ? <TimeRange value={range} onChange={setRange} /> : null}
        </div>
      ) : !moreOpen && isSecondaryServerTab(tab) ? (
        <MobileSectionBar label={LABELS[tab]} onAllSections={openMore} />
      ) : null}
      <ServerPane
        org={org}
        unit={unit}
        tab={tab}
        gates={gates}
        range={range}
        setRange={setRange}
        mobile={mobile}
        moreOpen={moreOpen}
        select={select}
      />
      {mobile && !consoleOpen ? (
        <MobileServerDock
          unit={unit}
          consoleAllowed={shown(gates.console)}
          onConsole={() => select("console")}
        />
      ) : null}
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
  const snapshot = useQuery(unitQuery(unit));
  const mobile = useIsMobile();
  const last = snapshot.data?.unit;
  const gone = (
    <Gone
      what="Server"
      name={last?.name}
      back={
        last === undefined
          ? { to: paths.home(org), label: "Go home" }
          : { to: paths.project(org, last.projectId), label: "Go to project" }
      }
    />
  );
  // Short-circuit when this client deleted the server so the page renders Gone instead of loading forever.
  if (deleted(client, unit)) return gone;
  return (
    <>
      {mobile && !last ? (
        <Link to={paths.home(org)} className="flex h-12 items-center px-4 text-sm focus-ring-inset">
          ← Back to Fleet
        </Link>
      ) : null}
      <Loaded query={snapshot} gone={gone} className="m-8">
        {({ unit: loaded }) => <ServerView org={org} unit={loaded} tab={tab} />}
      </Loaded>
    </>
  );
}
