import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { useCapability, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { fileRootsQuery } from "../api/files.ts";
import { dataOf, remoteOf, type QueryResult, type RemoteData } from "../api/remote.ts";
import { keyPatchesQuery, managedFilesQuery } from "../api/storage.ts";
import { useMe } from "../navigation/me.ts";
import { guarded, useSearchParam } from "../navigation/router.ts";
import { togglePin, usePins } from "../pins/pins.ts";
import { Card } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { Asked, ManageMenu, NoVolumes } from "./Manage.tsx";
import {
  managedConfigStateOf,
  notableOf,
  pathsOf,
  screenOf,
  type Filter,
  type ManagedConfigState,
} from "./notable.ts";
import { FilePane, FolderPane } from "./Panes.tsx";
import { dottedView, keepOf, type Row, type View } from "./tree.ts";
import { Tree } from "./Tree.tsx";
import { Filters, TreeHead } from "./TreeHead.tsx";
import { TreeToggle, useTreeShown } from "./TreeToggle.tsx";
import {
  gateOf,
  linkedOf,
  openedByPick,
  openedFor,
  parentOf,
  rootOf,
  selectedEntryOf,
  startOf,
  toggled,
  type ManagePrompt,
  type SelectedEntry,
} from "./workspace.ts";

type ManagedFile = Schemas["ManagedFile"];
type KeyPatch = Schemas["KeyPatch"];

const onPhone = () => globalThis.matchMedia("(max-width: 47.99rem)").matches;

const LOADING = { state: "loading" } as const;

const none = <T,>(): RemoteData<Array<T>> => ({ state: "empty", data: [] });

const asksFor = (right: Capability) => right.state === "allowed" || right.state === "failed";

const useNotables = (unit: string, roots: ReadonlyArray<string>, reads: Capability) => {
  const asks = asksFor(reads);
  const managedQuery = useQuery({ ...managedFilesQuery(unit), retry: false, enabled: asks });
  const patchesQuery = useQuery({ ...keyPatchesQuery(unit), retry: false, enabled: asks });
  const managed = asks
    ? remoteOf(managedQuery, (data) => data.files)
    : reads.state === "checking"
      ? LOADING
      : none<ManagedFile>();
  const patches = asks
    ? remoteOf(patchesQuery, (data) => data.patches)
    : reads.state === "checking"
      ? LOADING
      : none<KeyPatch>();
  const person = useMe().person.id;
  const pinList = `${person}:files:${unit}`;
  const notables = notableOf(dataOf(managed) ?? [], dataOf(patches) ?? [], usePins(pinList));
  const [filter, setFilter] = useState<Filter>("all");
  const view: Omit<View, "dotted"> = {
    extra: pathsOf(notables, "all"),
    keep: filter === "all" ? null : keepOf(roots, pathsOf(notables, filter)),
  };
  return {
    kept: managedConfigStateOf([managed, patches]),
    notables,
    filter,
    setFilter,
    view,
    togglePin: (path: string) => togglePin(pinList, path),
  };
};

interface PaneProps {
  readonly unit: Schemas["Unit"];
  readonly mounts: ReadonlyArray<Schemas["UnitMount"]>;
  readonly browsable: boolean;
  readonly notable: ReturnType<typeof useNotables>;
  readonly config: Capability;
  readonly start: Capability;
  readonly shown: SelectedEntry;
  readonly dotted: boolean;
  readonly kept: ReadonlyArray<string>;
  readonly back: ReactNode;
  readonly onDotted: () => void;
  readonly onAsk: (asking: ManagePrompt) => void;
  readonly onShow: (shown: SelectedEntry) => void;
}

function VolumePane({
  unit,
  mounts,
  browsable,
  notable,
  config,
  start,
  shown,
  dotted,
  kept,
  back,
  onDotted,
  onAsk,
  onShow,
}: PaneProps) {
  const write = useCapability({ action: "files.write", targets: { unit: unit.id } });
  return shown.folder ? (
    <FolderPane
      unit={unit.id}
      mounts={mounts}
      path={shown.path}
      browsable={browsable}
      write={write}
      start={start}
      back={back}
      dotted={dotted}
      kept={kept}
      onDotted={onDotted}
      onAsk={onAsk}
      onShow={onShow}
    />
  ) : (
    <FilePane
      unit={unit.id}
      shown={shown}
      browsable={browsable}
      onVolume={rootOf(mounts, shown.path) !== null}
      notable={notable.notables.get(shown.path)}
      read={notable.kept.state === "read"}
      config={config}
      start={start}
      back={back}
      onPin={() => notable.togglePin(shown.path)}
      onAsk={onAsk}
      onClose={() => onShow({ path: parentOf(shown.path), folder: true, size: 0 })}
      onOpen={(path, size) => onShow({ path, folder: false, size })}
    />
  );
}

function Workspace({
  unit,
  mounts,
  browsable,
  requested,
  notable,
  config,
  start,
  onAsk,
}: {
  readonly unit: Schemas["Unit"];
  readonly mounts: ReadonlyArray<Schemas["UnitMount"]>;
  readonly browsable: boolean;
  readonly requested: string | null;
  readonly notable: ReturnType<typeof useNotables>;
  readonly config: Capability;
  readonly start: Capability;
  readonly onAsk: (asking: ManagePrompt) => void;
}) {
  const roots = mounts.map((mount) => mount.target);
  const readsUsage = useCapability({
    action: "config.read",
    targets: { scope: `project:${unit.projectId}` },
  });
  const first: SelectedEntry = { path: startOf(mounts, requested), folder: true, size: 0 };
  const [shown, setShown] = useState<SelectedEntry>(first);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => openedFor(new Set(), roots, first));
  const [needle, setNeedle] = useState("");
  const [dotted, setDotted] = useState(false);
  const [paned, setPaned] = useState(() => linkedOf(mounts, requested) !== null);
  const tree = useTreeShown();
  const show = (next: SelectedEntry) =>
    guarded(() => {
      setShown(next);
      setPaned(true);
      setOpen(openedFor(open, roots, next));
    });
  const pick = (row: Row, unfold: boolean) =>
    guarded(() => {
      setShown(selectedEntryOf(row));
      setPaned(true);
      setOpen(
        openedByPick(open, roots, {
          path: row.path,
          unfold,
          refocus: onPhone() && row.path === shown.path,
        }),
      );
    });
  const pane: PaneProps = {
    unit,
    mounts,
    browsable,
    notable,
    config,
    start,
    shown,
    dotted,
    kept: [...roots, ...notable.view.extra],
    back: <TreeToggle shown={tree.shown} onBack={() => setPaned(false)} onToggle={tree.toggle} />,
    onDotted: () => setDotted((was) => !was),
    onAsk,
    onShow: show,
  };
  return (
    <Card
      className={cn(
        "grid min-h-128 overflow-hidden md:h-files md:grid-rows-1",
        tree.shown ? "md:grid-cols-files" : "md:grid-cols-1",
      )}
    >
      <div
        className={cn(
          "flex min-w-0 flex-col md:min-h-0 md:border-r",
          paned && "max-md:hidden",
          !tree.shown && "md:hidden",
        )}
      >
        <TreeHead
          needle={needle}
          filters={
            <Filters
              notables={notable.notables}
              filter={notable.filter}
              onFilter={notable.setFilter}
            />
          }
          actions={<ManageMenu folder={null} config={start} onAsk={onAsk} />}
          dotted={dotted}
          onNeedle={setNeedle}
          onDotted={setDotted}
          onFold={() => setOpen(new Set())}
        />
        <Tree
          unit={unit.id}
          mounts={mounts}
          open={open}
          view={dottedView(notable.view, dotted, needle)}
          notables={notable.notables}
          selected={shown.path}
          needle={needle.trim().toLowerCase()}
          usage={readsUsage.allowed}
          onToggle={(path, unfold) => setOpen(toggled(open, path, unfold))}
          onSelect={pick}
        />
      </div>
      <div className={cn("flex min-w-0 flex-col md:min-h-0", !paned && "max-md:hidden")}>
        <VolumePane {...pane} />
      </div>
    </Card>
  );
}

function Unread({ kept }: { readonly kept: ManagedConfigState }) {
  if (kept.state !== "unread") return null;
  return (
    <ProblemBanner
      title="Could not load managed files and keys"
      hint="Managed files and key patches are hidden until they can be loaded."
      error={kept.error}
      onRetry={kept.retry}
    />
  );
}

function Screen({
  unit,
  mounts,
  browsable,
  requested,
  notable,
  config,
  onAsk,
}: {
  readonly unit: Schemas["Unit"];
  readonly mounts: ReadonlyArray<Schemas["UnitMount"]>;
  readonly browsable: boolean;
  readonly requested: string | null;
  readonly notable: ReturnType<typeof useNotables>;
  readonly config: Capability;
  readonly onAsk: (asking: ManagePrompt) => void;
}) {
  const start = gateOf(config, notable.kept);
  switch (screenOf(mounts.length, notable.kept, notable.notables.size)) {
    case "loading":
      return (
        <Card className="grid place-items-center p-6">
          <Spinner />
        </Card>
      );
    case "unread":
      return null;
    case "empty":
      return (
        <NoVolumes
          readable={unit.config !== null}
          browsable={browsable}
          config={start}
          onAsk={onAsk}
        />
      );
    case "workspace":
      return (
        <Workspace
          key={`${String(browsable)}:${requested ?? ""}`}
          unit={unit}
          mounts={mounts}
          browsable={browsable}
          requested={requested}
          notable={notable}
          config={config}
          start={start}
          onAsk={onAsk}
        />
      );
  }
}

const mountsOf = (
  roots: QueryResult<Schemas["FileRoots"]>,
  browsable: boolean,
): RemoteData<ReadonlyArray<Schemas["UnitMount"]>> =>
  browsable
    ? remoteOf(
        roots,
        (data) => data.mounts,
        () => false,
      )
    : { state: "loaded", data: [] };

export function FilesTab({ unit }: { readonly unit: Schemas["Unit"] }) {
  const files = useCapability({ action: "files.read", targets: { unit: unit.id } });
  const browsable = asksFor(files);
  const roots = mountsOf(useQuery({ ...fileRootsQuery(unit.id), enabled: browsable }), browsable);
  const mounts = dataOf(roots) ?? [];
  const readsConfig = useCapability({
    action: "config.read",
    targets: { scope: `unit:${unit.id}` },
  });
  const notable = useNotables(
    unit.id,
    mounts.map((mount) => mount.target),
    readsConfig,
  );
  const config = useCapability({ action: "config.write", targets: { scope: `unit:${unit.id}` } });
  const [asking, setAsking] = useState<ManagePrompt>(null);
  const requested = useSearchParam("path");
  return (
    <div className="flex flex-col gap-3">
      <Unread kept={notable.kept} />
      {roots.state === "failed" ? (
        <ProblemBanner
          title="Could not load the server's volumes"
          error={roots.error}
          onRetry={roots.retry}
        />
      ) : roots.state === "loading" ? (
        <Card className="grid place-items-center p-6">
          <Spinner />
        </Card>
      ) : (
        <Screen
          unit={unit}
          mounts={mounts}
          browsable={browsable}
          requested={requested}
          notable={notable}
          config={config}
          onAsk={setAsking}
        />
      )}
      <Asked unit={unit.id} asking={asking} onClose={() => setAsking(null)} />
    </div>
  );
}
