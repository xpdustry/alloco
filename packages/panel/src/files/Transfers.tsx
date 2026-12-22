/**
 * Uploads, moves and compressions for the whole Files tab, and the drag and drop that starts them. One owner, so
 * the tree takes a drop while a file is open and a batch outlives the folder it started in.
 */
import { useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type ReactNode,
} from "react";

import { eyesOf, meQuery } from "../api/auth.ts";
import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import {
  alreadyExists,
  landingUnknown,
  useCompressArchive,
  useMoveFiles,
  type PathFailure,
} from "../api/files.ts";
import { cancelOperation } from "../api/operations.ts";
import { describeProblem, ProblemError, problemText } from "../api/problem.ts";
import { useMe } from "../navigation/me.ts";
import { useShell } from "../navigation/shell.ts";
import { Button } from "../ui/Button.tsx";
import { toast } from "../ui/Toaster.tsx";
import { nameOf } from "./download.ts";
import { itemsOf } from "./listing.ts";
import { isWritable, movesInto, undoOf, within, type PathMove } from "./moves.ts";
import { createTransferStore, type TransferState, type TransferStore } from "./transferStore.ts";
import { isBelowRow } from "./tree.ts";
import { useUploads } from "./uploads.tsx";
import { parentOf } from "./workspace.ts";

/** Names a drag as this page's own: never plain text, which the editor would take as typing. */
const ENTRIES = "application/x-alloco-entries";

const carries = (event: DragEvent, type: string) => event.dataTransfer.types.includes(type);
const carriesFiles = (event: DragEvent) => carries(event, "Files");

/** The editor takes a dropped file's text by itself. */
const isOverText = (event: DragEvent) =>
  event.target instanceof Element && event.target.closest("[contenteditable=true]") !== null;

/** False for what bubbles from a dialog: React sends it up here, though it opens over the page. */
const isWithin = (event: DragEvent) =>
  event.target instanceof Node && event.currentTarget.contains(event.target);

interface TransfersValue {
  readonly store: TransferStore;
  readonly write: Capability;
  /** Whether files can land in `directory`. */
  readonly takes: (directory: string) => boolean;
  readonly upload: (directory: string, files: ReadonlyArray<File>) => void;
  /** The moves bringing `paths` into `directory`, or null when there are none to make. */
  readonly plan: (
    paths: ReadonlyArray<string>,
    directory: string,
  ) => ReadonlyArray<PathMove> | null;
  readonly move: (moves: ReadonlyArray<PathMove>) => void;
  readonly compress: (archive: Schemas["ArchiveCompress"]) => void;
}

const Context = createContext<TransfersValue | null>(null);

export const useTransfers = () => {
  const value = use(Context);
  if (value === null) throw new Error("Files are transferred inside <Transfers>.");
  return value;
};

/** Redraws only when what `select` reads changes. */
export const useTransferState = <A,>(select: (state: TransferState) => A): A => {
  const { store } = useTransfers();
  return useSyncExternalStore(store.subscribe, () => select(store.get()));
};

const whatOf = (paths: ReadonlyArray<string>) => {
  const [only, ...others] = paths;
  return only !== undefined && others.length === 0 ? nameOf(only) : itemsOf(paths.length);
};

const NAMED = 3;

const reasonOf = (error: unknown) => {
  if (alreadyExists(error)) return "the destination already has an item with this name";
  if (!(error instanceof ProblemError)) return problemText(error);
  const { title, detail, points } = describeProblem(error.problem);
  return [detail ?? title, ...points].join("\n");
};

/** Says which batch holds the lane. */
export const waitFor = (running: TransferState["running"]) =>
  `Wait for the current ${running ?? "batch"} to finish`;

const reportFailures = (failures: ReadonlyArray<PathFailure>) => {
  const tried = failures.filter((failure) => failure.error !== null);
  const named = tried.slice(0, NAMED);
  const others = failures.length - named.length;
  toast(
    "danger",
    `Could not move ${whatOf(failures.map((failure) => failure.path))}`,
    [
      ...named.map(({ path, error }) => `${nameOf(path)}: ${reasonOf(error)}`),
      ...(others === 0 ? [] : [`${itemsOf(others)} more not moved`]),
    ].join("\n"),
  );
};

const useMoves = (unit: string, store: TransferStore) => {
  const action = useMoveFiles(unit);
  const run = (moves: ReadonlyArray<PathMove>, undoing = false) => {
    const [first] = moves;
    if (first === undefined) return false;
    const shown = store.shown();
    if (
      within(
        moves.map((move) => move.from),
        shown,
      )
    ) {
      toast("info", `Close ${nameOf(shown)} before moving it`);
      return false;
    }
    if (!store.begin("move")) {
      toast("info", waitFor(store.get().running));
      return false;
    }
    const directory = parentOf(first.to);
    void action
      .mutateAsync({
        moves,
        isOpen: (path) => within([path], store.shown()),
        onProgress: (done) =>
          store.report(
            `Moving ${done + 1} of ${moves.length} to ${directory}`,
            done / moves.length,
          ),
      })
      .finally(store.finish)
      .then(
        (failures) => {
          const left = new Set(failures.map((failure) => failure.path));
          const moved = moves.filter((move) => !left.has(move.from));
          if (failures.length > 0) reportFailures(failures);
          if (moved.length === 0) return;
          store.land(
            moved.map((move) => move.to),
            moved.map((move) => move.from),
          );
          const what = whatOf(moved.map((move) => move.from));
          if (undoing) toast("success", `Moved ${what} back`);
          else {
            toast("success", `Moved ${what} to ${directory}`, undefined, {
              label: "Undo",
              onClick: () => run(undoOf(moved), true),
            });
          }
        },
        (error: unknown) => toast("danger", "Could not move these items", problemText(error)),
      );
    return true;
  };
  return run;
};

/** Servers compressing now: leaving the Files tab and coming back must still find the way to cancel. */
const left = new Map<string, TransferStore>();

/** One person's work on one server: who signs in next must not find it. */
const placeOf = (me: Schemas["Me"], unit: string) => `${eyesOf(me)} ${unit}`;

/** Compresses beside the running server: nothing is paused, and a cancel leaves nothing behind. */
const useCompressions = (unit: string, store: TransferStore) => {
  const action = useCompressArchive(unit);
  const me = useMe();
  const client = useQueryClient();
  const place = placeOf(me, unit);
  /** Says how it ended, unless someone else signed in meanwhile. */
  const say = (...notice: Parameters<typeof toast>) => {
    const now = client.getQueryData(meQuery.queryKey);
    if (now === undefined || (now !== null && eyesOf(now) === eyesOf(me))) toast(...notice);
  };
  return (archive: Schemas["ArchiveCompress"]) => {
    if (!store.begin("compression")) {
      toast("info", waitFor(store.get().running));
      return;
    }
    left.set(place, store);
    const name = nameOf(archive.archive);
    const doing = `Compressing ${whatOf(archive.sources)} into ${name}`;
    store.report(doing, 0);
    let ended = false;
    const stoppable = (operationId: string) =>
      store.allowStop(() => {
        store.allowStop(null);
        store.report(`Cancelling ${name}`, store.get().fraction);
        // Accepted, it is still followed to its end, which alone says whether it stopped.
        cancelOperation(operationId, () => !ended).catch((error: unknown) => {
          // It ended meanwhile, and the strip may already be about the next one.
          if (ended) return;
          say("danger", `Could not cancel ${name}`, reasonOf(error));
          store.report(doing, store.get().fraction);
          stoppable(operationId);
        });
      });
    void action
      .mutateAsync({
        ...archive,
        onAccepted: stoppable,
        onProgress: ({ done, total }) =>
          store.report(store.get().progress, total === 0 ? 1 : done / total),
      })
      .finally(() => {
        ended = true;
        left.delete(place);
        store.finish();
      })
      .then(
        (ended) => {
          if (ended === "stopped") {
            say("info", `Cancelled ${name}`, "Nothing was created.");
            return;
          }
          if (ended === "needs_attention") {
            say("danger", `${name} needs attention`, "Find its operation under Activity.");
            return;
          }
          store.land([archive.archive]);
          say("success", `Created ${name}`);
        },
        (error: unknown) => {
          if (landingUnknown(error)) {
            say(
              "danger",
              `Could not confirm ${name} was created`,
              "It may be there all the same. Refresh to see.",
            );
          } else say("danger", `Could not create ${name}`, reasonOf(error));
        },
      );
  };
};

/** Files from the computer, without the folders among them: a browser hands those over as empty files. */
const droppedFiles = (event: DragEvent) => {
  const items = [...event.dataTransfer.items].filter((item) => item.kind === "file");
  const files = items.filter((item) => item.webkitGetAsEntry()?.isDirectory !== true);
  if (files.length < items.length) {
    toast(
      "info",
      "Folders cannot be uploaded",
      "Upload a .zip or .tar.gz of the folder instead, then choose Extract here from its menu.",
    );
  }
  return files.flatMap((item) => item.getAsFile() ?? []);
};

export function Transfers({
  unit,
  mounts,
  write,
  shown,
  children,
}: {
  readonly unit: string;
  readonly mounts: ReadonlyArray<Pick<Schemas["UnitMount"], "target" | "volumeId" | "readOnly">>;
  readonly write: Capability;
  /** The open file or folder, which cannot move from under the person. */
  readonly shown: string;
  readonly children: ReactNode;
}) {
  const me = useMe();
  const [store] = useState(() => left.get(placeOf(me, unit)) ?? createTransferStore(shown));
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- tells a batch under way, and an Undo pressed later, what is open now.
  useLayoutEffect(() => store.show(shown), [store, shown]);
  const uploads = useUploads(unit, store);
  const move = useMoves(unit, store);
  const compress = useCompressions(unit, store);
  return (
    <Context
      value={{
        store,
        write,
        takes: (directory) => isWritable(mounts, directory),
        upload: uploads.run,
        plan: (paths, directory) => movesInto(mounts, paths, directory),
        move: (planned) => move(planned),
        compress,
      }}
    >
      {/* What no folder took ends here, so a missed file never replaces the page. */}
      <div
        className="contents"
        onDragOver={(event) => {
          store.over(null);
          if (!carriesFiles(event) || isOverText(event)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "none";
        }}
        onDragLeave={(event) => {
          const into = event.relatedTarget;
          if (!(into instanceof Node && event.currentTarget.contains(into))) store.over(null);
        }}
        onDrop={(event) => {
          store.endDrag();
          if (carriesFiles(event) && !isOverText(event)) event.preventDefault();
        }}
      >
        {children}
      </div>
      {uploads.dialog}
    </Context>
  );
}

export function TransferStatus() {
  const progress = useTransferState((state) => state.progress);
  const fraction = useTransferState((state) => state.fraction);
  const stop = useTransferState((state) => state.stop);
  const percent = fraction === null ? null : Math.round(fraction * 100);
  return progress === null ? null : (
    <div className="flex min-h-11 min-w-0 shrink-0 items-center gap-2 border-t px-3 text-xs">
      <div className="flex min-w-0 flex-1 flex-col gap-1.5 py-2">
        <div className="flex gap-2 tabular-nums">
          <p role="status" className="min-w-0 flex-1 truncate">
            {progress}
          </p>
          {percent === null ? null : (
            <span aria-hidden className="text-muted-foreground">
              {percent}%
            </span>
          )}
        </div>
        {percent === null ? null : (
          <div
            role="progressbar"
            aria-label={progress}
            aria-valuenow={percent}
            className="h-1 overflow-hidden rounded-full bg-muted"
          >
            <div
              className="h-full rounded-full bg-primary motion-safe:transition-all"
              style={{ width: `${percent}%` }}
            />
          </div>
        )}
      </div>
      {stop === null ? null : (
        <Button size="toolbar" variant="ghost" onClick={stop}>
          Cancel
        </Button>
      )}
    </div>
  );
}

/** Makes an element take files and entries for `directory`; with null it takes nothing. */
export const useDropZone = (directory: string | null) => {
  const { store, write, takes, upload, plan, move } = useTransfers();
  const over = useTransferState((state) => directory !== null && state.over === directory);
  const effectOf = (event: DragEvent) => {
    if (directory === null || !write.allowed || store.get().running !== null) return null;
    if (carriesFiles(event)) return takes(directory) ? "copy" : null;
    return carries(event, ENTRIES) && plan(store.get().dragged, directory) !== null ? "move" : null;
  };
  /**
   * An entry this folder refuses stops here: the folder around it must not take a drop aimed at this
   * one. Files go on up, to where a missed one is kept from replacing the page.
   */
  const refuse = (event: DragEvent) => {
    if (directory === null || !carries(event, ENTRIES)) return;
    event.stopPropagation();
    store.over(null);
  };
  return {
    over,
    target: {
      onDragOver: (event: DragEvent) => {
        if (!isWithin(event)) return;
        const effect = effectOf(event);
        if (effect === null) {
          refuse(event);
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = effect;
        store.over(directory);
      },
      onDrop: (event: DragEvent) => {
        if (!isWithin(event)) return;
        const effect = effectOf(event);
        if (effect === null || directory === null) {
          refuse(event);
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        const { dragged } = store.get();
        store.endDrag();
        if (effect === "copy") upload(directory, droppedFiles(event));
        else move(plan(dragged, directory) ?? []);
      },
    },
  };
};

/**
 * True for a few seconds after `path` arrived. With `covers`, also after anything arrived below it:
 * a folder stands for what it keeps out of sight.
 */
export const useLanded = (path: string, covers: boolean) =>
  useTransferState(
    ({ landed }) =>
      landed.has(path) || (covers && [...landed.keys()].some((each) => isBelowRow(each, path))),
  );

/** The pointer carries a short label: the browser's own picture is the whole row. */
const label = (event: DragEvent, text: string) => {
  const ghost = document.createElement("div");
  ghost.className =
    "fixed -top-20 left-0 max-w-64 truncate rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground";
  ghost.textContent = text;
  document.body.append(ghost);
  event.dataTransfer.setDragImage(ghost, -12, -8);
  setTimeout(() => ghost.remove());
};

/** Makes an element drag `paths()`, the selection or itself; with a null `path` it stays put. */
export const useDragSource = (path: string | null, paths: () => ReadonlyArray<string>) => {
  const { store, write } = useTransfers();
  const mobile = useShell() === "phone";
  const dragged = useTransferState((state) => path !== null && state.dragged.includes(path));
  const started = useRef(false);
  const end = () => {
    if (started.current) store.endDrag();
    started.current = false;
  };
  const onGone = useEffectEvent(end);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- a row removed while dragged never hears its dragend.
  useEffect(() => () => onGone(), []);
  const draggable = path !== null && write.allowed && !mobile;
  return {
    dragged,
    source: {
      draggable,
      onDragStart: (event: DragEvent) => {
        if (!draggable) return;
        const moving = paths();
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(ENTRIES, "");
        label(event, whatOf(moving));
        started.current = true;
        store.drag(moving);
      },
      onDragEnd: end,
    },
  };
};
