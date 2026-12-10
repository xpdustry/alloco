import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Pencil } from "lucide-react";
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
import { FilesTab } from "../files/FilesTab.tsx";
import { HistoryList } from "../history/HistoryList.tsx";
import { Gone } from "../navigation/Gone.tsx";
import { navigate, paths, SERVER_TABS, type ServerTab } from "../navigation/router.ts";
import { AccessTab } from "../org/AccessTab.tsx";
import { allOf } from "../org/gates.ts";
import { Volumes } from "../projects/Volumes.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Page } from "../ui/Page.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { Tabs, type TabItem } from "../ui/Tabs.tsx";
import { VariablesPanel } from "../variables/VariablesPanel.tsx";
import { AddressLine, useAddresses } from "./Addresses.tsx";
import { NetworkTab } from "./NetworkTab.tsx";
import { Overview } from "./Overview.tsx";
import { PowerControls } from "./PowerControls.tsx";
import { RenameServerDialog } from "./RenameServerDialog.tsx";
import { RestartBadge } from "./RestartNeeded.tsx";
import { RunsCard } from "./RunsCard.tsx";
import { RunsWhat } from "./RunsWhat.tsx";
import { SettingsTab } from "./SettingsTab.tsx";
import { KindTile, StateBadge } from "./UnitState.tsx";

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

const TABS: Readonly<Record<ServerTab, (props: TabProps) => ReactNode>> = {
  overview: ({ org, unit }) => <Overview org={org} unit={unit} />,
  console: ({ unit }) => <ConsoleTab key={unit.id} unit={unit} />,
  files: ({ unit }) => <FilesTab unit={unit} />,
  backups: ({ org, unit }) => <ServerBackups org={org} unit={unit} />,
  variables: ({ unit }) => (
    <VariablesPanel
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
  settings: ({ org, unit }) => <SettingsTab org={org} unit={unit} />,
  network: ({ unit }) => <NetworkTab unit={unit} />,
  access: ({ org, unit }) => <AccessTab org={org} scope={`unit:${unit.id}`} />,
  history: ({ org, unit }) => (
    <div className="flex flex-col gap-5">
      <RunsCard unit={unit.id} />
      <HistoryList
        scope={`unit:${unit.id}`}
        units={new Map([[unit.id, { name: unit.name, org }]])}
        here={unit.id}
      />
    </div>
  ),
};

function Subtitle({ unit, network }: { readonly unit: Unit; readonly network: boolean }) {
  const address = useAddresses(unit, network).find((each) => each.kind !== "inside");
  return (
    <>
      <RunsWhat unit={unit} />
      {address === undefined ? null : <AddressLine address={address} />}
    </>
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
              className="pointer-coarse:size-11"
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

function ServerView({
  org,
  unit,
  tab: asked,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly tab: ServerTab;
}) {
  const gates = useTabGates(unit);
  // Backups used to live under Volumes: links there from people who only see backups land on them.
  const tab =
    asked === "volumes" && !shown(gates.volumes) && shown(gates.backups) ? "backups" : asked;
  const items: ReadonlyArray<TabItem<ServerTab>> = SERVER_TABS.filter((id) => shown(gates[id])).map(
    (id) => ({ id, label: LABELS[id] }),
  );
  return (
    <Page
      icon={<KindTile unit={unit} size="lg" />}
      title={
        <span className="flex flex-wrap items-center gap-x-2">
          {unit.name}
          <StateBadge unit={unit} />
          <RestartBadge unit={unit} />
        </span>
      }
      description={<Subtitle unit={unit} network={gates.network.allowed} />}
      actions={
        <>
          <PowerControls unit={unit} />
          <MoreMenu unit={unit} />
        </>
      }
    >
      <Tabs
        label="Server sections"
        items={items}
        value={tab}
        onChange={(next) => navigate(paths.server(org, unit.id, next))}
      />
      {shown(gates[tab]) ? (
        TABS[tab]({ org, unit })
      ) : (
        <EmptyState icon="lock" title="You do not have access to this section">
          {gates[tab].reason}
        </EmptyState>
      )}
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
    <Loaded query={snapshot} gone={gone} className="m-8">
      {({ unit: loaded }) => <ServerView org={org} unit={loaded} tab={tab} />}
    </Loaded>
  );
}
