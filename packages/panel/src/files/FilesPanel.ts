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
import { deniedBecause, type Gate, gateOf, type AccessAnswers } from "../api/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetMe } from "../api/session.ts";
import { CheckAccess, GetVolumeUsage } from "../api/sharedQueries.ts";
import { followChoice, KeepChoice } from "../browser/localChoices.ts";
import { LookAt } from "../navigation/Navigation.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Card, Pane, PaneBar } from "../ui/Card.ts";
import { cn } from "../ui/cn.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { GroupHead } from "../ui/Group.ts";
import { Icon, type IconName, Spinner } from "../ui/Icons.ts";
import { failureNotice, notice, undoTaskNotice } from "../ui/notices.ts";
import { problemOf } from "../ui/problem.ts";
import { Viewport } from "../ui/Viewport.ts";
import { moveId, movedWords, MoveFiles } from "./fileCommands.ts";
import { FileDragging } from "./fileDragging.ts";
import { notablesOf, pathsOf } from "./fileFilters.ts";
import { type FilesPlace, isOnVolume, placeOf, searchFor } from "./fileLocation.ts";
import { isWritable, joinPath, mountAt, movesInto, nameOf } from "./filePaths.ts";
import { ListFileRoots, ListFiles, ListKeyPatches } from "./filesApi.ts";
import { FilesLive } from "./filesLive.ts";
import { FilesMessage, FilesModel, FilesProps, ManagedAsking } from "./filesProtocol.ts";
import { FileTransferBar } from "./FileTransferBar.ts";
import { FileTransfers } from "./fileTransfers.ts";
import { HoldFiles } from "./fileUploads.ts";
import { FolderBrowser } from "./FolderBrowser.ts";
import { ReadKeptDraft } from "./keptDrafts.ts";
import { KeyPatchDialog } from "./KeyPatchDialog.ts";
import { ManagedFileDialog } from "./ManagedFileDialog.ts";
import { ManagedFileView } from "./ManagedFileView.ts";
import { ManagedKeysAside } from "./ManagedKeysAside.ts";
import { OpenFile } from "./OpenFile.ts";
import { askedIn, ManageMenu, PlaceMenu } from "./placeMenus.ts";
import { ListManagedFiles } from "./unitManagedFilesApi.ts";

const DOTTED = "alloco_files_dotted";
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
  readonly me: Query.Result<typeof GetMe>;
}

const mountsIn = ({ access, roots }: Pick<Reads, "access" | "roots">, unitId: Ids.UnitId) =>
  asksFor(gateOf(access, checksFor(unitId).read)) ? (retainedQueryValue(roots)?.mounts ?? []) : [];

const notablesIn = ({ managed, patches, me }: Reads, unitId: Ids.UnitId) =>
  notablesOf(
    retainedQueryValue(managed)?.files ?? [],
    retainedQueryValue(patches)?.patches ?? [],
    (retainedQueryValue(me)?.pins.files ?? [])
      .filter((pin) => pin.unitId === unitId)
      .map(({ path }) => path),
  );

const stateOf = (reads: Reads, { unitId, search }: FilesProps) => {
  const mounts = mountsIn(reads, unitId);
  const notables = notablesIn(reads, unitId);
  return { mounts, notables, place: placeOf(mounts, search, pathsOf(notables)) };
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
  reads: Reads & { readonly beside: Listing },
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
    pathsOf(notables).includes(file)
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

const HoldOver = Command.make(
  "HoldOver",
  { args: { round: Schema.Finite, folder: Schema.String } },
  (held) => Effect.as(Effect.sleep(HOLD), FilesMessage.HeldOver(held)),
);

const Unland = Command.make("Unland", { args: { round: Schema.Finite } }, ({ round }) =>
  Effect.as(Effect.sleep(LANDED), FilesMessage.Unlanded({ round })),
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
  },
) =>
  h.section
    .key("off-volume")
    .class("flex min-h-0 min-w-0 flex-1 flex-col")
    .attr("aria-label", options.folder)
    .children(
      PaneBar(h, "gap-1 phone:gap-0").children(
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
              "You can view this server's configuration, but not its volume files. Managed files and key patches are in the Go to menu.",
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
    retry: { pending: read.waiting },
  });

const ManagedUnread = (h: Html.H<FilesMessage>, reads: ReadonlyArray<Read>) =>
  h.div.key("unread").children(
    ProblemBanner(h, {
      title: "Could not load managed files and keys",
      raised: false,
      error: reads.find(AsyncResult.isFailure)?.cause ?? null,
      retry: { pending: reads.some(({ waiting }) => waiting) },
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
    usages: {
      queryMany: GetVolumeUsage,
      args: ({ props, queries }) =>
        props.readsUsage
          ? (retainedQueryValue(queries.roots)?.mounts ?? []).map(({ volumeId }) => ({
              params: { volumeId },
            }))
          : [],
    },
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
    known: null,
    dotted: true,
    dragged: [],
    over: null,
    hold: 0,
    dragFrom: null,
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
      const { place } = stateOf($.queries, $.props);
      return $.evolve({ known: foundIn($.queries.beside, place) ?? $.model.known });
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
    ReadDotted: ($, { on }) => $.evolve({ dotted: on }),
    PickedDotted: ($, { on }) =>
      $.run(KeepChoice.make({ key: DOTTED, value: on ? "on" : "off" }).pipe(Command.asNoop)),
    Dragged: ($, { signal }) => {
      switch (signal._tag) {
        case "Started":
          return $.evolve({ dragged: signal.paths, dragFrom: null });
        case "Ended": {
          const { dragFrom, hold } = $.model;
          const next = $.evolve({ dragged: [], over: null, hold: hold + 1, dragFrom: null });
          return dragFrom === null || dragFrom === stateOf($.queries, $.props).place.folder
            ? next
            : next.run(visit(dragFrom, true));
        }
        case "Over": {
          const round = $.model.hold + 1;
          const next = $.evolve({ over: signal.folder, hold: round });
          return signal.into === null
            ? next
            : next.run(HoldOver.make({ round, folder: signal.into }));
        }
        case "DroppedEntries": {
          const moves = movesInto(mountsIn($.queries, $.props.unitId), signal.paths, signal.folder);
          if (moves === null) return $.model;
          const moving = moveOf(moves, stateOf($.queries, $.props).place, $.props.unitId);
          return moving._tag === "Refused"
            ? $.send(ToastProvider, moving.notice)
            : $.evolve({ dragFrom: null }).run(moving.command);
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
    HeldOver: ($, { round, folder }) => {
      const { place } = stateOf($.queries, $.props);
      if ($.model.hold !== round || place.file !== null || place.folder === folder) return $.model;
      const { dragged, dragFrom } = $.model;
      return $.evolve({ dragFrom: dragged.length === 0 ? null : (dragFrom ?? place.folder) }).run(
        visit(folder, true),
      );
    },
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
      const pins = retainedQueryValue($.queries.me)?.pins;
      if (pins === undefined) return $.model;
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
  },
  subscriptions: ({ props }) => [
    followChoice(DOTTED, (value) => FilesMessage.ReadDotted({ on: value !== "off" })),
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
    const { unitId, projectId, readable, up, artwork } = h.props;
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
    const extra = pathsOf(notables);
    const loading =
      mayRead.state === "checking" ||
      (browsable && !AsyncResult.isSuccess(roots)) ||
      (kept === "loading" && mounts.length === 0);
    const { asking } = model;
    const workspace = () => {
      const { file, folder } = place;
      const known = model.known?.path === file ? model.known : null;
      const { found, waiting } = lookedUp(reads.beside, place, mounts, known);
      const shown =
        found !== null || waiting || (file !== null && extra.includes(file)) ? file : null;
      const notable = notables.find(({ path }) => path === shown);
      const usages = new Map(
        reads.usages.flatMap(({ args, result }) => {
          const usage = retainedQueryValue(result)?.usage;
          return usage === undefined ? [] : [[args.params.volumeId, usage] as const];
        }),
      );
      const openPane = (path: string) => {
        const frame = { unitId, path, pinned: notable?.pinned === true, up, artwork };
        const close = () => FilesMessage.Opened({ path: folder, folder: true });
        const events = {
          Closed: close,
          ToggledPin: () => FilesMessage.ToggledPin({ path }),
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
                : "desk:grid-rows-[minmax(20rem,1fr)_minmax(0,auto)] desk:xl:grid-cols-[minmax(0,1fr)_20rem] desk:xl:grid-rows-1",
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
            }),
            patch === null
              ? null
              : ManagedKeysAside(h, { key: "keys", props: { unitId, patch, write: config } }),
          );
      };
      return [
        // An open file has a phone's whole screen.
        phone && shown !== null
          ? null
          : h.div
              .key("head")
              .class("@container/group phone:px-4 phone:pt-4")
              .children(
                GroupHead(h, {
                  id: h.id("files"),
                  icon: "folder",
                  title: "Files",
                  actions: [PlaceMenu(h, mounts, usages, notables, { file: shown, folder })],
                }),
              ),
        (shown === null ? Card : Pane)(
          h,
          cn(
            "flex h-0 min-h-0 grow flex-col overflow-hidden own-scroller desk:min-h-96",
            shown === null ? "phone:mx-3.75 phone:mb-4" : "phone:border-b-0!",
          ),
        )
          .key("workspace")
          .onMount(
            FileDragging({ mounts, enabled: write.allowed }).pipe(
              Mount.map((signal) => FilesMessage.Dragged({ signal })),
            ),
          )
          .children(
            h.div
              .key("pane")
              .class("flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto")
              .attr("data-dockless", shown !== null ? "" : undefined)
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
                            OpenedFolder: ({ path }) => FilesMessage.Opened({ path, folder: true }),
                            OpenedFile: ({ path }) => FilesMessage.Opened({ path, folder: false }),
                            PickedFiles: ({ folder: into, files }) =>
                              FilesMessage.PickedFiles({ folder: into, files }),
                            PickedMoves: ({ moves }) => FilesMessage.PickedMoves({ moves }),
                            PickedManaged: ({ action }) => askedIn(action, folder),
                            ToggledDotted: () => FilesMessage.PickedDotted({ on: !model.dotted }),
                          },
                        }),
                      )
                  : null,
                shown !== null || isOnVolume(mounts, folder)
                  ? null
                  : OffVolume(h, { folder, browsable, manage }),
              ),
            FileTransferBar(h, {
              key: "transfers",
              props: { unitId, picked: model.picked },
              onEmit: { Uploaded: ({ files }) => FilesMessage.Uploaded({ files }) },
            }),
          ),
      ];
    };
    const screen = () => {
      if (browsable && AsyncResult.isFailure(roots)) return [RootsFailed(h, roots)];
      if (loading) return [FilePlaceholder(h)];
      if (mounts.length > 0 || notables.length > 0) return workspace();
      return kept === "unread" ? [] : [NoVolumes(h, { readable, browsable, manage })];
    };
    return h.div
      .class("@container/files flex min-h-0 min-w-0 flex-1 flex-col gap-3 desk:-mb-7")
      .children(
        kept === "unread" ? ManagedUnread(h, [reads.managed, reads.patches]) : null,
        ...screen(),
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
                subject: {
                  unitId,
                  patch: null,
                  target: asking.target,
                  fixed: asking.fixed,
                },
              },
              onEmit: { Closed: () => FilesMessage.ClosedManaged() },
            })
          : null,
      );
  },
});

export const FilesPanel = FilesPanelNoDeps.pipe(Component.provide(FilesLive));
