import { type Files, Ids } from "@alloco/contract";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Component, Mount, type Query, Subscription } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { UpdatePin } from "../account/accountCommands.ts";
import {
  deniedBecause,
  type Gate,
  gateOf,
  type AccessAnswers,
} from "../account/shared/accessGates.ts";
import { ListPins } from "../account/shared/accountOrgNodeApi.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetMe } from "../api/session.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { followChoice, KeepChoice } from "../browser/localChoices.ts";
import { LookAt } from "../navigation/Navigation.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Pane, PaneBar } from "../ui/Card.ts";
import { cn } from "../ui/cn.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon, type IconName, Spinner } from "../ui/Icons.ts";
import { failureNotice, notice, undoTaskNotice } from "../ui/notices.ts";
import { problemOf } from "../ui/problem.ts";
import { Viewport } from "../ui/Viewport.ts";
import { ListManagedFiles } from "../unit-sections/unitManagedFilesApi.ts";
import { ExplorerSplit } from "./ExplorerSplit.ts";
import { moveId, movedWords, MoveFiles } from "./fileCommands.ts";
import { FileDragging } from "./fileDragging.ts";
import { notablesOf, pathsOf } from "./fileNotables.ts";
import { isWritable, joinPath, mountAt, movesInto, nameOf } from "./filePaths.ts";
import { ListFileRoots, ListFiles, ListKeyPatches } from "./filesApi.ts";
import { FilesLive } from "./filesLive.ts";
import { type FilesPlace, isOnVolume, placeOf, searchFor } from "./filesPlace.ts";
import { FilesMessage, FilesModel, FilesProps, ManagedAsking } from "./filesProtocol.ts";
import { FileTransferBar } from "./FileTransferBar.ts";
import { FileTransfers } from "./fileTransfers.ts";
import { FileTree } from "./FileTree.ts";
import { HoldFiles } from "./fileUploads.ts";
import { FolderBrowser } from "./FolderBrowser.ts";
import { ReadKeptDraft } from "./keptDrafts.ts";
import { KeyPatchDialog } from "./KeyPatchDialog.ts";
import { ManagedFileDialog } from "./ManagedFileDialog.ts";
import { ManagedFileView } from "./ManagedFileView.ts";
import { ManagedKeysAside } from "./ManagedKeysAside.ts";
import { OpenFile } from "./OpenFile.ts";
import { askedIn, ManageMenu, TreeHead, TreeToggle } from "./treeHead.ts";
import { openedFor, toggled } from "./treeRows.ts";

const DOTTED = "alloco_files_dotted";
const TREE = "alloco_files_tree";
const HOLD = Duration.millis(700);
const LANDED = Duration.seconds(4);

type Mounts = Files.FileRoots["mounts"];
type H = Html.H<FilesMessage>;

const checksFor = (unitId: Ids.UnitId) => ({
  read: { action: "files.read", targets: { unit: unitId } } as const,
  write: { action: "files.write", targets: { unit: unitId } } as const,
  restart: { action: "files.saveAndRestart", targets: { unit: unitId } } as const,
  seeConfig: { action: "config.read", targets: { scope: `unit:${unitId}` as const } } as const,
  config: { action: "config.write", targets: { scope: `unit:${unitId}` as const } } as const,
});

/** A right that could not be checked is tried all the same. */
const asksFor = ({ state }: Gate) => state === "allowed" || state === "failed";

interface Reads {
  readonly access: AccessAnswers;
  readonly roots: AsyncResult.AsyncResult<Files.FileRoots, unknown>;
  readonly managed: AsyncResult.AsyncResult<
    { readonly files: Parameters<typeof notablesOf>[0] },
    unknown
  >;
  readonly patches: AsyncResult.AsyncResult<
    { readonly patches: Parameters<typeof notablesOf>[1] },
    unknown
  >;
  readonly pins: AsyncResult.AsyncResult<
    { readonly files: ReadonlyArray<{ readonly unitId: string; readonly path: string }> },
    unknown
  >;
}

const mountsIn = ({ access, roots }: Pick<Reads, "access" | "roots">, unitId: Ids.UnitId) =>
  asksFor(gateOf(access, checksFor(unitId).read)) ? (retainedQueryValue(roots)?.mounts ?? []) : [];

const notablesIn = ({ managed, patches, pins }: Reads, unitId: Ids.UnitId) =>
  notablesOf(
    retainedQueryValue(managed)?.files ?? [],
    retainedQueryValue(patches)?.patches ?? [],
    (retainedQueryValue(pins)?.files ?? [])
      .filter((pin) => pin.unitId === unitId)
      .map(({ path }) => path),
  );

const stateOf = (reads: Reads, { unitId, search }: FilesProps) => {
  const mounts = mountsIn(reads, unitId);
  const notables = notablesIn(reads, unitId);
  return { mounts, notables, place: placeOf(mounts, search, pathsOf(notables, "all")) };
};

type Listing = AsyncResult.AsyncResult<Files.FileListing, unknown>;

/** The open file as its folder lists it. */
const foundIn = (listing: Listing, { file, folder }: FilesPlace): FilesModel["known"] => {
  if (file === null || !AsyncResult.isSuccess(listing)) return null;
  const entry = listing.value.entries.find(
    ({ name, type }) => type !== "directory" && joinPath(folder, name) === file,
  );
  return entry === undefined
    ? null
    : { path: file, size: entry.size, hidden: entry.managed === "hidden" };
};

/** Text that was never saved outlives its file, so it opens again without one. */
const seekDraft = (
  reads: Reads & { readonly me: Query.Result<typeof GetMe>; readonly beside: Listing },
  { known }: FilesModel,
  props: FilesProps,
) => {
  const { place, notables } = stateOf(reads, props);
  const { file } = place;
  const person = retainedQueryValue(reads.me)?.person.id ?? null;
  const settled = AsyncResult.isSuccess(reads.beside) && !reads.beside.waiting;
  return file === null ||
    person === null ||
    !settled ||
    known?.path === file ||
    foundIn(reads.beside, place) !== null ||
    pathsOf(notables, "all").includes(file)
    ? null
    : ReadKeptDraft.make({ person, unitId: props.unitId, path: file }).pipe(
        Command.map((draft) => FilesMessage.ReadDraft({ path: file, kept: draft !== null })),
      );
};

const managedRead = ({ access, managed, patches }: Reads, unitId: Ids.UnitId) => {
  const see = gateOf(access, checksFor(unitId).seeConfig);
  if (see.state === "checking") return "loading";
  if (!asksFor(see)) return "read";
  if (AsyncResult.isFailure(managed) || AsyncResult.isFailure(patches)) return "unread";
  return AsyncResult.isSuccess(managed) && AsyncResult.isSuccess(patches) ? "read" : "loading";
};

const HoldOver = Command.make("HoldOver", { args: { folder: Schema.String } }, ({ folder }) =>
  Effect.as(Effect.sleep(HOLD), FilesMessage.HeldOver({ folder })),
);

const Unland = Command.make("Unland", { args: { round: Schema.Finite } }, ({ round }) =>
  Effect.as(Effect.sleep(LANDED), FilesMessage.Unlanded({ round })),
);

/** Hiding or showing the tree removes the button that did it, so its counterpart takes the focus. */
const FocusTreeToggle = Command.make(
  "FocusTreeToggle",
  { args: { shown: Schema.Boolean } },
  ({ shown }) =>
    Effect.yieldNow.pipe(
      Effect.andThen(
        Effect.sync(() =>
          document
            .querySelector<HTMLElement>(`[data-explorer-toggle="${shown ? "hide" : "show"}"]`)
            ?.focus({ preventScroll: true }),
        ),
      ),
    ),
);

const visit = (path: string, folder: boolean) =>
  LookAt.make({ search: searchFor(path, folder) }).pipe(Command.asNoop);

const isWithin = (paths: ReadonlyArray<string>, path: string) =>
  paths.some((each) => path === each || path.startsWith(`${each}/`));

const moveOf = (moves: ReadonlyArray<Files.FileRename>, place: FilesPlace, unitId: Ids.UnitId) => {
  const from = moves.map((move) => move.from);
  const shown = place.file ?? place.folder;
  return isWithin(from, shown)
    ? ({
        _tag: "Refused",
        notice: notice("info", `Close ${nameOf(shown)} before moving it`),
      } as const)
    : ({
        _tag: "Moving",
        command: MoveFiles.make({ unitId, moves }).pipe(
          Command.match({
            onSuccess: () => FilesMessage.SucceededMove({ moves }),
            onFailure: (problem) => FilesMessage.FailedMove({ problem }),
          }),
        ),
      } as const);
};

const landing = ({ landed }: FilesModel, paths: ReadonlyArray<string>) => ({
  landed: { round: landed.round + 1, paths },
});

const FilePlaceholder = (h: H) =>
  Pane(h, "grid place-items-center p-6").children(Spinner(h, "text-muted-foreground"));

const NoVolumes = (
  h: H,
  { readable, browsable, manage }: { readable: boolean; browsable: boolean; manage: Gate },
) => {
  const offer = (key: string, icon: IconName, label: string, dialog: "managed" | "keys") =>
    manage.allowed
      ? Button(h, {
          size: "sm",
          onPress: askedIn(dialog, null),
          children: [Icon(h, icon), label],
        })
      : GatedButton(h, {
          key,
          props: { gate: manage, size: "sm", icon, label },
          onEmit: { Pressed: () => askedIn(dialog, null) },
        });
  return Pane(h, "phone:border-b-0!")
    .key("empty")
    .children(
      EmptyState(h, {
        icon: "archive",
        title: "No volumes to browse",
        description: !readable
          ? "You do not have permission to view mounted volumes."
          : browsable
            ? "No mounted volumes. You can add managed files or managed keys."
            : "You can view settings, but not files. Managed files and managed keys are available here.",
      }),
      readable
        ? h.div
            .class("flex flex-wrap justify-center gap-2 px-4 pb-6")
            .children(
              offer("file", "filePen", "New managed file", "managed"),
              offer("keys", "key", "Manage keys in a file", "keys"),
            )
        : null,
    );
};

const OffVolume = (
  h: H,
  options: {
    readonly folder: string;
    readonly browsable: boolean;
    readonly manage: Gate;
    readonly treeShown: boolean;
  },
) =>
  h.section
    .key("off-volume")
    .class("flex min-h-0 min-w-0 flex-1 flex-col")
    .attr("aria-label", options.folder)
    .children(
      PaneBar(h, "gap-1 phone:gap-0").children(
        TreeToggle(h, options.treeShown),
        h.div.class("min-w-0 flex-1 pr-1").children(
          CopyValue(h, {
            key: "path",
            props: { text: options.folder, what: "Folder path", path: "line" },
          }),
        ),
        ManageMenu(h, options.manage, options.folder),
      ),
      options.browsable
        ? EmptyState(h, {
            icon: "folder",
            title: "Not on a volume",
            description: "Only files managed by Alloco appear here.",
          })
        : EmptyState(h, {
            icon: "lock",
            title: "Managed files only",
            description:
              "You can view this server's configuration, but not its volume files. The tree only shows managed files and key patches.",
          }),
    );

const writeAt = (write: Gate, mounts: Mounts, path: string) =>
  write.allowed && isOnVolume(mounts, path) && !isWritable(mounts, path)
    ? deniedBecause("This volume is mounted read-only.")
    : write;

const manageGate = (config: Gate, read: ReturnType<typeof managedRead>) =>
  !config.allowed || read === "read"
    ? config
    : deniedBecause(
        read === "loading"
          ? "Loading managed files and keys for this server."
          : "Could not load managed files and keys for this server.",
      );

const lookedUp = (
  beside: Parameters<typeof foundIn>[0],
  place: Parameters<typeof foundIn>[1],
  mounts: Parameters<typeof isOnVolume>[0],
  known: ReturnType<typeof foundIn>,
) => ({
  found: foundIn(beside, place) ?? known,
  waiting: place.file !== null && isOnVolume(mounts, place.file) && AsyncResult.isInitial(beside),
});

type Read = AsyncResult.AsyncResult<unknown, unknown>;

const RootsFailed = (
  h: Html.H<FilesMessage>,
  read: { readonly cause: unknown; readonly waiting: boolean },
) =>
  ProblemBanner(h, {
    title: "Could not load the server's volumes",
    raised: false,
    error: read.cause,
    retry: { onPress: FilesMessage.ClickedRetry(), pending: read.waiting },
  });

const ManagedUnread = (h: Html.H<FilesMessage>, reads: ReadonlyArray<Read>) =>
  h.div.key("unread").children(
    ProblemBanner(h, {
      title: "Could not load managed files and keys",
      raised: false,
      error: reads.find(AsyncResult.isFailure)?.cause ?? null,
      retry: {
        onPress: FilesMessage.ClickedRetry(),
        pending: reads.some(({ waiting }) => waiting),
      },
    }),
  );

export const FilesPanelNoDeps = Html.component({
  name: "FilesPanel",
  props: FilesProps,
  model: FilesModel,
  message: FilesMessage,
  reads: { viewport: Viewport },
  queries: {
    me: {
      query: GetMe,
      args: () => ({}),
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? FilesMessage.LearnedPerson() : undefined,
    },
    access: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: Object.values(checksFor(props.unitId)) }),
    },
    roots: {
      query: ListFileRoots,
      args: ({ props: { unitId }, queries }) =>
        asksFor(gateOf(queries.access, checksFor(unitId).read))
          ? { params: { unitId } }
          : undefined,
      onChange: (result) => (AsyncResult.isSuccess(result) ? FilesMessage.ReadRoots() : undefined),
    },
    managed: {
      query: ListManagedFiles,
      args: ({ props: { unitId }, queries }) =>
        asksFor(gateOf(queries.access, checksFor(unitId).seeConfig))
          ? { params: { unitId } }
          : undefined,
    },
    patches: {
      query: ListKeyPatches,
      args: ({ props: { unitId }, queries }) =>
        asksFor(gateOf(queries.access, checksFor(unitId).seeConfig))
          ? { params: { unitId } }
          : undefined,
    },
    pins: { query: ListPins, args: () => ({}) },
    beside: {
      query: ListFiles,
      args: ({ props, queries }) => {
        const mounts = retainedQueryValue(queries.roots)?.mounts ?? [];
        const { file, folder } = placeOf(mounts, props.search, []);
        return file === null || !isOnVolume(mounts, folder)
          ? undefined
          : { params: { unitId: props.unitId }, query: { path: folder } };
      },
      dropPrevious: true,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? FilesMessage.ReadListing() : undefined,
    },
  },
}).make({
  init: () => ({
    open: [],
    known: null,
    paned: null,
    needle: "",
    filter: "all" as const,
    dotted: true,
    treeShown: true,
    flipping: false,
    dragged: [],
    over: null,
    landed: { round: 0, paths: [] },
    picked: null,
    uploaded: null,
    busy: false,
    asking: null,
    asked: false,
    asks: 0,
  }),
  onPropsChange: (props, previous) =>
    props.search === previous.search ? undefined : FilesMessage.ChangedPlace(),
  update: {
    ChangedPlace: ($) => {
      const { mounts, place } = stateOf($.queries, $.props);
      const roots = mounts.map(({ target }) => target);
      return $.evolve({
        paned: true,
        known: foundIn($.queries.beside, place) ?? $.model.known,
        open: openedFor($.model.open, roots, place.file ?? place.folder, place.file === null),
      });
    },
    ReadRoots: ($) => {
      if ($.model.open.length > 0) return $.model;
      const { mounts, place } = stateOf($.queries, $.props);
      const roots = mounts.map(({ target }) => target);
      return $.evolve({
        open: openedFor([], roots, place.file ?? place.folder, place.file === null),
      });
    },
    ReadListing: ($) => {
      const found = foundIn($.queries.beside, stateOf($.queries, $.props).place);
      const seek = seekDraft($.queries, $.model, $.props);
      if (found !== null) return $.evolve({ known: found });
      return seek === null ? $.model : $.run(seek);
    },
    LearnedPerson: ($) => {
      const seek = seekDraft($.queries, $.model, $.props);
      return seek === null ? $.model : $.run(seek);
    },
    ReadDraft: ($, { path, kept }) =>
      kept ? $.evolve({ known: { path, size: 0, hidden: false } }) : $.model,
    Opened: ($, { path, folder }) => $.run(visit(path, folder)),
    OpenedCopy: ($, { path }) =>
      $.run(LookAt.make({ search: searchFor(path, false), unguarded: true }).pipe(Command.asNoop)),
    PickedRow: ($, { path, folder, unfold }) => {
      const { mounts, place } = stateOf($.queries, $.props);
      const roots = mounts.map(({ target }) => target);
      const next = $.evolve({
        paned: true,
        open: folder
          ? toggled(openedFor($.model.open, roots, path, false), path, unfold)
          : $.model.open,
      });
      return (place.file ?? place.folder) === path ? next : next.run(visit(path, folder));
    },
    ToggledFolder: ($, { path, unfold }) =>
      $.evolve({ open: (open) => toggled(open, path, unfold) }),
    ClickedFold: ($) => $.evolve({ open: [] }),
    ShowedPane: ($, { paned }) => $.evolve({ paned }),
    ChangedNeedle: ($, { needle }) => $.evolve({ needle }),
    PickedFilter: ($, { filter }) => $.evolve({ filter }),
    ReadDotted: ($, { on }) => $.evolve({ dotted: on }),
    PickedDotted: ($, { on }) =>
      $.run(KeepChoice.make({ key: DOTTED, value: on ? "on" : "off" }).pipe(Command.asNoop)),
    ReadTree: ($, { shown }) =>
      $.model.flipping
        ? $.evolve({ treeShown: shown, flipping: false }).run(
            FocusTreeToggle.make({ shown }).pipe(Command.asNoop),
          )
        : $.evolve({ treeShown: shown }),
    ClickedTree: ($) =>
      $.evolve({ flipping: true }).run(
        KeepChoice.make({ key: TREE, value: $.model.treeShown ? "off" : "on" }).pipe(
          Command.asNoop,
        ),
      ),
    Dragged: ($, { signal }) => {
      switch (signal._tag) {
        case "Started":
          return $.evolve({ dragged: signal.paths });
        case "Ended":
          return $.evolve({ dragged: [], over: null });
        case "Over": {
          const next = $.evolve({ over: signal.folder });
          return signal.folder === null || !signal.row || $.model.open.includes(signal.folder)
            ? next
            : next.run(HoldOver.make({ folder: signal.folder }));
        }
        case "DroppedEntries": {
          const moves = movesInto(mountsIn($.queries, $.props.unitId), signal.paths, signal.folder);
          if (moves === null) return $.model;
          const moving = moveOf(moves, stateOf($.queries, $.props).place, $.props.unitId);
          return moving._tag === "Refused"
            ? $.send(ToastProvider, moving.notice)
            : $.run(moving.command);
        }
        case "DroppedFiles": {
          const next = $.run(
            HoldFiles.make({ folder: signal.folder, files: signal.files }).pipe(
              Command.map((files) => FilesMessage.HeldFiles({ folder: signal.folder, files })),
            ),
          );
          return signal.skipped
            ? next.send(
                ToastProvider,
                notice(
                  "info",
                  "Folders cannot be uploaded",
                  "Upload a .zip or .tar.gz of the folder instead, then choose Extract here from its menu.",
                ),
              )
            : next;
        }
      }
    },
    HeldOver: ($, { folder }) =>
      $.model.over === folder ? $.evolve({ open: (open) => toggled(open, folder, true) }) : $.model,
    PickedMoves: ($, { moves }) => {
      const moving = moveOf(moves, stateOf($.queries, $.props).place, $.props.unitId);
      return moving._tag === "Refused"
        ? $.send(ToastProvider, moving.notice)
        : $.run(moving.command);
    },
    SucceededMove: ($, { moves }) => {
      const next = landing(
        $.model,
        moves.map(({ to }) => to),
      );
      return $.evolve(next)
        .run(Unland.make({ round: next.landed.round }))
        .send(ToastProvider, undoTaskNotice(movedWords(moves), moveId(moves)));
    },
    FailedMove: ($, { problem }) => $.send(ToastProvider, failureNotice(problem.title, problem)),
    MovedBack: ($, { paths }) => {
      const next = landing($.model, paths);
      return $.evolve(next).run(Unland.make({ round: next.landed.round }));
    },
    Unlanded: ($, { round }) =>
      $.model.landed.round === round ? $.evolve({ landed: { round, paths: [] } }) : $.model,
    PickedFiles: ($, { folder, files, as }) =>
      $.run(
        HoldFiles.make({ folder, files, ...(as === undefined ? {} : { as }) }).pipe(
          Command.map((heldFiles) => FilesMessage.HeldFiles({ folder, files: heldFiles })),
        ),
      ),
    HeldFiles: ($, { folder, files }) =>
      $.evolve({ picked: (picked) => ({ round: (picked?.round ?? 0) + 1, folder, files }) }),
    Uploaded: ($, { files }) => {
      const { file } = stateOf($.queries, $.props).place;
      const replaced = files.find(({ path }) => path === file);
      const next = landing(
        $.model,
        files.map(({ path }) => path),
      );
      return $.evolve({
        ...next,
        ...(replaced === undefined
          ? {}
          : {
              uploaded: { path: replaced.path, round: next.landed.round, size: replaced.size },
            }),
      }).run(Unland.make({ round: next.landed.round }));
    },
    ChangedTransfer: ($, { busy }) => ($.model.busy === busy ? $.model : $.evolve({ busy })),
    AskedManaged: ($, { asking }) => $.evolve({ asking, asked: true, asks: (asks) => asks + 1 }),
    ClosedManaged: ($) => $.evolve({ asked: false }),
    ToggledPin: ($, { path }) => {
      const { unitId } = $.props;
      const pins = retainedQueryValue($.queries.pins);
      if (pins === null) return $.model;
      const pinned = pins.files.some((pin) => pin.unitId === unitId && pin.path === path);
      return $.run(
        UpdatePin.make({ payload: { pin: { unitId, path }, pinned: !pinned } }).pipe(
          Command.match({
            onSuccess: () => FilesMessage.SettledPin(),
            onFailure: (error) =>
              FilesMessage.FailedPin({ path, pinned: !pinned, problem: problemOf(error) }),
          }),
        ),
      );
    },
    SettledPin: ($) => $.model,
    FailedPin: ($, { path, pinned, problem }) =>
      $.send(
        ToastProvider,
        failureNotice(`Could not ${pinned ? "pin" : "unpin"} ${nameOf(path)}`, problem),
      ),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  subscriptions: ({ props }) => [
    followChoice(DOTTED, (value) => FilesMessage.ReadDotted({ on: value !== "off" })),
    followChoice(TREE, (value) => FilesMessage.ReadTree({ shown: value !== "off" })),
    Subscription.make(
      "transfers",
      Stream.unwrap(Effect.map(FileTransfers, ({ changes }) => changes(props.unitId))).pipe(
        Stream.map((transfer) => FilesMessage.ChangedTransfer({ busy: transfer !== null })),
      ),
    ),
    Subscription.make(
      "returned",
      Stream.unwrap(Effect.map(FileTransfers, ({ returned }) => returned(props.unitId))).pipe(
        Stream.map((paths) => FilesMessage.MovedBack({ paths })),
      ),
    ),
  ],
  view: (h, model) => {
    const { unitId, projectId, readable, readsUsage, up, artwork } = h.props;
    const reads = h.queries;
    const { access, roots } = reads;
    const phone = h.reads.viewport.shell === "phone";
    const checks = checksFor(unitId);
    const mayRead = gateOf(access, checks.read);
    const browsable = asksFor(mayRead);
    const write = gateOf(access, checks.write);
    const config = gateOf(access, checks.config);
    const kept = managedRead(reads, unitId);
    const manage = manageGate(config, kept);
    const { mounts, notables, place } = stateOf(reads, h.props);
    const extra = pathsOf(notables, "all");
    const loading =
      mayRead.state === "checking" ||
      (browsable && !AsyncResult.isSuccess(roots)) ||
      (kept === "loading" && mounts.length === 0);
    const { asking } = model;
    const workspace = () => {
      const { file, folder } = place;
      const paned = model.paned ?? (mounts.length === 1 || place.linked);
      const known = model.known?.path === file ? model.known : null;
      const { found, waiting } = lookedUp(reads.beside, place, mounts, known);
      const shown =
        found !== null || waiting || (file !== null && extra.includes(file)) ? file : null;
      const notable = notables.find(({ path }) => path === shown);
      const alone = phone && shown !== null;
      const covered = alone ? "hidden" : "@max-xl/files:hidden";
      const takesDrops = write.allowed;
      const back = [TreeToggle(h, model.treeShown)];
      const openPane = (path: string) => {
        const frame = { unitId, path, pinned: notable?.pinned === true, up, artwork };
        const close = () => FilesMessage.Opened({ path: folder, folder: true });
        const events = {
          Closed: close,
          ToggledPin: () => FilesMessage.ToggledPin({ path }),
          AskedTree: () => FilesMessage.ShowedPane({ paned: false }),
        };
        if (notable !== undefined && notable.managed !== null)
          return ManagedFileView(h, {
            key: `managed:${notable.managed.id}`,
            props: {
              ...frame,
              projectId,
              file: notable.managed,
              volumeId: mountAt(mounts, path)?.volumeId ?? null,
              write: config,
            },
            onEmit: events,
            slots: { back },
          });
        const patch = notable?.patch ?? null;
        const { uploaded } = model;
        return h.div
          .key(`file:${path}`)
          .class(
            cn(
              "min-h-0 min-w-0 flex-1 phone:flex phone:flex-col desk:grid",
              patch === null
                ? "desk:grid-rows-1"
                : "desk:grid-rows-keys desk:xl:grid-cols-keys desk:xl:grid-rows-1",
            ),
          )
          .children(
            OpenFile(h, {
              key: "file",
              props: {
                ...frame,
                person: retainedQueryValue(reads.me)?.person.id ?? null,
                size: found?.size ?? (waiting ? null : 0),
                readable: browsable,
                managed: found?.hidden === true,
                write: writeAt(write, mounts, path),
                restart: gateOf(access, checks.restart),
                manage: kept === "read" && patch === null ? manage : null,
                uploaded:
                  uploaded?.path === path ? { round: uploaded.round, size: uploaded.size } : null,
              },
              onEmit: {
                ...events,
                Opened: (copy) => FilesMessage.OpenedCopy({ path: copy.path }),
                AskedKeys: () =>
                  FilesMessage.AskedManaged({
                    asking: ManagedAsking.Keys({ target: path, fixed: true }),
                  }),
                PickedFiles: ({ files, as }) => FilesMessage.PickedFiles({ folder, files, as }),
              },
              slots: { back },
            }),
            patch === null
              ? null
              : ManagedKeysAside(h, { key: "keys", props: { unitId, patch, write: config } }),
          );
      };
      return Pane(
        h,
        cn(
          "flex h-0 min-h-0 grow flex-col overflow-hidden own-scroller desk:min-h-96",
          alone && "border-b-0!",
        ),
      )
        .key("workspace")
        .onMount(
          FileDragging({ mounts, enabled: takesDrops }).pipe(
            Mount.map((signal) => FilesMessage.Dragged({ signal })),
          ),
        )
        .children(
          ExplorerSplit(h, {
            key: "split",
            props: {
              phone,
              closed: !model.treeShown && !alone,
              treeClass: paned ? covered : "",
            },
            slots: {
              tree: [
                ...TreeHead(h, model, { notables, manage }),
                FileTree(h, {
                  key: "tree",
                  props: {
                    unitId,
                    mounts,
                    open: model.open,
                    selected: shown ?? folder,
                    needle: model.needle,
                    filter: model.filter,
                    dotted: model.dotted,
                    notables,
                    readsUsage,
                    draggable: takesDrops && !phone,
                    dragged: model.dragged,
                    over: model.over,
                    landed: model.landed.paths,
                  },
                  onEmit: {
                    Toggled: ({ path, unfold }) => FilesMessage.ToggledFolder({ path, unfold }),
                    Picked: ({ row, unfold }) =>
                      FilesMessage.PickedRow({ path: row.path, folder: row.folder, unfold }),
                    ShowedHidden: () => FilesMessage.PickedDotted({ on: true }),
                  },
                }),
              ],
              pane: [
                h.div
                  .key("pane")
                  .class(
                    cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto", !paned && covered),
                  )
                  .attr("data-dockless", paned && shown !== null ? "" : undefined)
                  .children(
                    shown === null ? null : openPane(shown),
                    isOnVolume(mounts, folder)
                      ? h.div
                          .key("folder")
                          .class(shown === null ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden")
                          .children(
                            FolderBrowser(h, {
                              key: "folder",
                              props: {
                                unitId,
                                folder,
                                mounts,
                                write: writeAt(write, mounts, folder),
                                manage,
                                dotted: model.dotted,
                                kept: extra,
                                dragged: model.dragged,
                                over: model.over,
                                landed: model.landed.paths,
                                busy: model.busy,
                              },
                              onEmit: {
                                OpenedFolder: ({ path }) =>
                                  FilesMessage.Opened({ path, folder: true }),
                                OpenedFile: ({ path }) =>
                                  FilesMessage.Opened({ path, folder: false }),
                                PickedFiles: ({ folder: into, files }) =>
                                  FilesMessage.PickedFiles({ folder: into, files }),
                                PickedMoves: ({ moves }) => FilesMessage.PickedMoves({ moves }),
                                PickedManaged: ({ action }) => askedIn(action, folder),
                                ToggledDotted: () =>
                                  FilesMessage.PickedDotted({ on: !model.dotted }),
                              },
                              slots: { back },
                            }),
                          )
                      : null,
                    shown !== null || isOnVolume(mounts, folder)
                      ? null
                      : OffVolume(h, { folder, browsable, manage, treeShown: model.treeShown }),
                  ),
              ],
            },
          }),
          FileTransferBar(h, {
            key: "transfers",
            props: { unitId, picked: model.picked },
            onEmit: { Uploaded: ({ files }) => FilesMessage.Uploaded({ files }) },
          }),
        );
    };
    const screen = () => {
      if (browsable && AsyncResult.isFailure(roots)) return RootsFailed(h, roots);
      if (loading) return FilePlaceholder(h);
      if (mounts.length > 0 || notables.length > 0) return workspace();
      return kept === "unread" ? null : NoVolumes(h, { readable, browsable, manage });
    };
    return h.div
      .class("@container/files flex min-h-0 min-w-0 flex-1 flex-col gap-3 desk:-mb-7")
      .children(
        kept === "unread" ? ManagedUnread(h, [reads.managed, reads.patches]) : null,
        screen(),
        asking?._tag === "File"
          ? ManagedFileDialog(h, {
              key: `file:${model.asks}`,
              props: {
                open: model.asked,
                unitId,
                projectId,
                folder: asking.folder,
                file: null,
                files: retainedQueryValue(reads.managed)?.files ?? [],
              },
              onEmit: { Closed: () => FilesMessage.ClosedManaged() },
            })
          : null,
        asking?._tag === "Keys"
          ? KeyPatchDialog(h, {
              key: `keys:${model.asks}`,
              props: {
                open: model.asked,
                unitId,
                patch: null,
                target: asking.target,
                fixed: asking.fixed,
              },
              onEmit: { Closed: () => FilesMessage.ClosedManaged() },
            })
          : null,
      );
  },
});

export const FilesPanel = FilesPanelNoDeps.pipe(Component.provide(FilesLive));
