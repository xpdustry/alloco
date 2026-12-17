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
import { describeProblem, ProblemError, problemText } from "../api/problem.ts";
import { useMe } from "../navigation/me.ts";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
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
    if (first === undefined) return;
    const shown = store.shown();
    if (
      within(
        moves.map((move) => move.from),
        shown,
      )
    ) {
      toast("info", `Close ${nameOf(shown)} before moving it`);
      return;
    }
    if (!store.begin("move")) {
      toast("info", waitFor(store.get().running));
      return;
    }
    const directory = parentOf(first.to);
    void action
      .mutateAsync({
        moves,
        isOpen: (path) => within([path], store.shown()),
        onProgress: (done) => store.report(`Moving ${done + 1} of ${moves.length} to ${directory}`),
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
  };
  return run;
};

/** Compresses beside the running server: nothing is paused. */
const useCompressions = (unit: string, store: TransferStore) => {
  const action = useCompressArchive(unit);
  const me = useMe();
  const client = useQueryClient();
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
    const name = nameOf(archive.archive);
    store.report(`Compressing ${whatOf(archive.sources)} into ${name}`);
    void action
      .mutateAsync(archive)
      .finally(store.finish)
      .then(
        (ended) => {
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
  const [store] = useState(() => createTransferStore(shown));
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
  return progress === null ? null : (
    <p role="status" className="shrink-0 truncate border-t px-3 py-1.5 text-xs tabular-nums">
      {progress}
    </p>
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
  const mobile = useIsMobile();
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
