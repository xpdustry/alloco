import { useQuery } from "@tanstack/react-query";
import { useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";

import { useCapability, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { fileRootsQuery, filesQuery } from "../api/files.ts";
import { dataOf, remoteOf, type QueryResult, type RemoteData } from "../api/remote.ts";
import { keyPatchesQuery, managedFilesQuery, volumesQuery } from "../api/storage.ts";
import { useMobileKeyboard } from "../console/mobileKeyboard.ts";
import { guarded, navigate, useRoutePath, useSearchParam } from "../navigation/router.ts";
import { useFilePins, useTogglePin } from "../pins/pins.ts";
import { Card } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { useFlag } from "../ui/useFlag.ts";
import { FolderViews } from "./FolderEntries.tsx";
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
import { Transfers, TransferStatus } from "./Transfers.tsx";
import { dottedView, keepOf, type Row, type View } from "./tree.ts";
import { Tree } from "./Tree.tsx";
import { Filters, TreeHead } from "./TreeHead.tsx";
import { TreeToggle } from "./TreeToggle.tsx";
import {
  gateOf,
  linkedEntryOf,
  linkedOf,
  linkSearchOf,
  openedByPick,
  openedFor,
  parentOf,
  rootOf,
  selectedEntryOf,
  toggled,
  type FileLink,
  type ManagePrompt,
  type SelectedEntry,
} from "./workspace.ts";

type ManagedFile = Schemas["ManagedFile"];
type KeyPatch = Schemas["KeyPatch"];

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
  const togglePin = useTogglePin();
  const notables = notableOf(dataOf(managed) ?? [], dataOf(patches) ?? [], useFilePins(unit));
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
    togglePin: (path: string) => togglePin({ unitId: unit, path }),
  };
};

interface PaneProps {
  readonly unit: Schemas["Unit"];
  readonly mounts: ReadonlyArray<Schemas["UnitMount"]>;
  readonly browsable: boolean;
  readonly notable: ReturnType<typeof useNotables>;
  readonly config: Capability;
  readonly start: Capability;
  readonly write: Capability;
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
  write,
  shown,
  dotted,
  kept,
  back,
  onDotted,
  onAsk,
  onShow,
}: PaneProps) {
  const volumes = useQuery(volumesQuery(unit.projectId)).data?.volumes;
  const root = rootOf(mounts, shown.path);
  const volumeId = mounts.find((mount) => mount.target === root)?.volumeId;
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
      volume={root === null ? null : volumes?.find((each) => each.id === volumeId)}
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

const useHydratedFile = (
  unitId: string,
  browsable: boolean,
  mounts: ReadonlyArray<Schemas["UnitMount"]>,
  linkedFile: string | null,
  listed: ReadonlyMap<string, SelectedEntry>,
): SelectedEntry | null => {
  const pendingFile =
    linkedFile !== null && rootOf(mounts, linkedFile) !== null && !listed.has(linkedFile)
      ? linkedFile
      : null;
  const parent = pendingFile === null ? null : parentOf(pendingFile);
  const listing = useQuery({
    ...filesQuery(unitId, parent ?? "/"),
    enabled: browsable && parent !== null && rootOf(mounts, parent) !== null,
  });
  if (pendingFile === null || parent === null) return null;
  const prefix = parent === "/" ? "" : parent;
  const hit = listing.data?.entries.find(
    (entry) => entry.type !== "directory" && `${prefix}/${entry.name}` === pendingFile,
  );
  if (hit === undefined) return null;
  return {
    path: pendingFile,
    folder: false,
    size: hit.size,
    hidden: hit.managed === "hidden",
  };
};

const useWorkspaceNavigation = ({
  unitId,
  browsable,
  mounts,
  roots,
  extra,
  link,
}: {
  readonly unitId: string;
  readonly browsable: boolean;
  readonly mounts: ReadonlyArray<Schemas["UnitMount"]>;
  readonly roots: ReadonlyArray<string>;
  readonly extra: ReadonlyArray<string>;
  readonly link: FileLink;
}) => {
  const here = useRoutePath();
  const [listed, setListed] = useState<ReadonlyMap<string, SelectedEntry>>(() => new Map());
  const linkedFile = linkedOf(mounts, link.file, extra);
  const hydrated = useHydratedFile(unitId, browsable, mounts, linkedFile, listed);
  const knownListed = hydrated === null ? listed : new Map(listed).set(hydrated.path, hydrated);
  const linked = linkedEntryOf(mounts, link, knownListed, extra);
  const [shown, setShown] = useState<SelectedEntry>(linked);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => openedFor(new Set(), roots, linked));
  const paneRef = useRef<HTMLDivElement>(null);
  const [paned, setPaned] = useState(
    () => mounts.length === 1 || linkedOf(mounts, link.path, extra) !== null || linkedFile !== null,
  );
  // Back and Forward, or a reloaded `?file=` link whose parent listing just arrived, update `shown`.
  const [followed, setFollowed] = useState({
    path: link.path,
    file: link.file,
    target: linked.path,
  });
  const syncNeeded =
    followed.path !== link.path ||
    followed.file !== link.file ||
    (linkedFile !== null && linked.path === linkedFile && followed.target !== linkedFile);
  if (syncNeeded) {
    setFollowed({ path: link.path, file: link.file, target: linked.path });
    if (hydrated !== null) setListed(knownListed);
    if (linked.path !== shown.path || linked.folder !== shown.folder) {
      setShown(linked);
      setPaned(true);
      setOpen(openedFor(open, roots, linked));
    }
  }
  const visit = (next: SelectedEntry) => {
    setShown(next);
    setPaned(true);
    if (!next.folder) setListed(new Map(listed).set(next.path, next));
    if (next.path !== shown.path) navigate(`${here}${linkSearchOf(next)}`);
  };
  return {
    shown,
    open,
    setOpen,
    paneRef,
    paned,
    setPaned,
    show: (next: SelectedEntry) =>
      guarded(() => {
        visit(next);
        setOpen(openedFor(open, roots, next));
      }),
    pick: (row: Row, unfold: boolean) =>
      guarded(() => {
        visit(selectedEntryOf(row));
        setOpen(
          openedByPick(open, roots, {
            path: row.path,
            unfold,
            refocus: paneRef.current?.offsetWidth === 0 && row.path === shown.path,
          }),
        );
      }),
  };
};

function Workspace({
  unit,
  mounts,
  browsable,
  link,
  notable,
  config,
  start,
  onAsk,
}: {
  readonly unit: Schemas["Unit"];
  readonly mounts: ReadonlyArray<Schemas["UnitMount"]>;
  readonly browsable: boolean;
  readonly link: FileLink;
  readonly notable: ReturnType<typeof useNotables>;
  readonly config: Capability;
  readonly start: Capability;
  readonly onAsk: (asking: ManagePrompt) => void;
}) {
  const roots = mounts.map((mount) => mount.target);
  const write = useCapability({ action: "files.write", targets: { unit: unit.id } });
  const readsUsage = useCapability({
    action: "config.read",
    targets: { scope: `project:${unit.projectId}` },
  });
  const nav = useWorkspaceNavigation({
    unitId: unit.id,
    browsable,
    mounts,
    roots,
    extra: notable.view.extra,
    link,
  });
  const [needle, setNeedle] = useState("");
  const [dotted, toggleDotted] = useFlag("alloco_files_dotted", true);
  const setDotted = (on: boolean) => {
    if (on !== dotted) toggleDotted();
  };
  const [treeShown, toggleTree] = useFlag("alloco_files_tree", true);
  const card = useRef<HTMLDivElement>(null);
  // Hiding or showing removes the button pressed: focus its counterpart so the keyboard isn't lost.
  const flipTree = () => {
    flushSync(toggleTree);
    card.current
      ?.querySelector<HTMLElement>(`[data-explorer-toggle="${treeShown ? "show" : "hide"}"]`)
      ?.focus();
  };
  const pane: PaneProps = {
    unit,
    mounts,
    browsable,
    notable,
    config,
    start,
    write,
    shown: nav.shown,
    dotted,
    kept: [...roots, ...notable.view.extra],
    back: <TreeToggle shown={treeShown} onBack={() => nav.setPaned(false)} onShow={flipTree} />,
    onDotted: toggleDotted,
    onAsk,
    onShow: nav.show,
  };
  return (
    <Transfers unit={unit.id} mounts={mounts} write={write} shown={nav.shown.path}>
      <Card
        ref={card}
        className={cn(
          "grid h-0 min-h-0 grow grid-rows-1 overflow-hidden md:min-h-96",
          treeShown ? "@xl/files:grid-cols-files" : "grid-cols-1",
        )}
      >
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-col @xl/files:border-r",
            nav.paned && "@max-xl/files:hidden",
            !treeShown && "@xl/files:hidden",
          )}
        >
          <TreeHead
            onReturn={() => nav.setPaned(true)}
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
            onFold={() => nav.setOpen(new Set())}
            onHide={flipTree}
          />
          <Tree
            unit={unit.id}
            mounts={mounts}
            open={nav.open}
            view={dottedView(notable.view, dotted, needle)}
            notables={notable.notables}
            selected={nav.shown.path}
            needle={needle.trim().toLowerCase()}
            usage={readsUsage.allowed}
            onToggle={(path, unfold) => nav.setOpen(toggled(nav.open, path, unfold))}
            onSelect={nav.pick}
            onShowDotted={() => setDotted(true)}
          />
        </div>
        <div
          ref={nav.paneRef}
          className={cn(
            "flex min-h-0 min-w-0 flex-col overflow-y-auto",
            !nav.paned && "@max-xl/files:hidden",
          )}
        >
          <FolderViews>
            <VolumePane {...pane} />
          </FolderViews>
          <TransferStatus />
        </div>
      </Card>
    </Transfers>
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
  link,
  notable,
  config,
  onAsk,
}: {
  readonly unit: Schemas["Unit"];
  readonly mounts: ReadonlyArray<Schemas["UnitMount"]>;
  readonly browsable: boolean;
  readonly link: FileLink;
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
          key={String(browsable)}
          unit={unit}
          mounts={mounts}
          browsable={browsable}
          link={link}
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
  const mobile = useIsMobile();
  const workspace = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false);
  const { inset } = useMobileKeyboard(mobile, workspace, focused);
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
  const link: FileLink = { path: useSearchParam("path"), file: useSearchParam("file") };
  return (
    <div
      ref={workspace}
      className="@container/files flex min-h-0 min-w-0 flex-1 flex-col gap-3 md:-mb-7"
      style={inset ? { paddingBottom: inset } : undefined}
      onFocus={(event) =>
        setFocused(event.target.isContentEditable || event.target instanceof HTMLInputElement)
      }
      onBlur={() => setFocused(false)}
    >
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
          link={link}
          notable={notable}
          config={config}
          onAsk={setAsking}
        />
      )}
      <Asked unit={unit.id} asking={asking} onClose={() => setAsking(null)} />
    </div>
  );
}
