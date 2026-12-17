/**
 * What the Files tab is dragging, uploading or moving. Kept outside React state so crossing a row or
 * a step of progress redraws what shows it, not a listing of thousands, and so a batch under way
 * reads what is open now rather than when it started.
 */
type Batch = "upload" | "move" | "compression";

/** As long as the `landed` animation runs. */
const LANDED_MS = 4_000;

export interface TransferState {
  /** Paths dragged from this page; empty for files from the computer. */
  readonly dragged: ReadonlyArray<string>;
  /** The folder a drop would land in now. */
  readonly over: string | null;
  /** One batch at a time: a move could otherwise bring a file under an upload replacing that path. */
  readonly running: Batch | null;
  readonly progress: string | null;
  /** Paths that just arrived, each with the landing that brought it. */
  readonly landed: ReadonlyMap<string, symbol>;
}

export const createTransferStore = (shown: string) => {
  let state: TransferState = {
    dragged: [],
    over: null,
    running: null,
    progress: null,
    landed: new Map(),
  };
  let open = shown;
  const listeners = new Set<() => void>();
  const set = (change: Partial<TransferState>) => {
    const next = { ...state, ...change };
    if (
      next.dragged === state.dragged &&
      next.over === state.over &&
      next.running === state.running &&
      next.progress === state.progress &&
      next.landed === state.landed
    ) {
      return;
    }
    state = next;
    for (const listener of listeners) listener();
  };
  return {
    get: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    drag: (dragged: ReadonlyArray<string>) => set({ dragged, over: null }),
    over: (over: string | null) => set({ over }),
    endDrag: () => {
      if (state.dragged.length > 0 || state.over !== null) set({ dragged: [], over: null });
    },
    /** Takes the lane for a batch; false while another holds it. */
    begin: (running: Batch) => {
      if (state.running !== null) return false;
      set({ running });
      return true;
    },
    report: (progress: string | null) => set({ progress }),
    finish: () => set({ running: null, progress: null }),
    /**
     * Marks what arrived for a few seconds; a path landing again meanwhile starts over. What
     * `left` another place, as an Undo does, is no longer marked there.
     */
    land: (paths: ReadonlyArray<string>, left: ReadonlyArray<string> = []) => {
      const landing = Symbol("landing");
      const kept = [...state.landed].filter(([path]) => !left.includes(path));
      set({ landed: new Map([...kept, ...paths.map((path) => [path, landing] as const)]) });
      setTimeout(
        () => set({ landed: new Map([...state.landed].filter(([, each]) => each !== landing)) }),
        LANDED_MS,
      );
    },
    /** The file or folder open now. */
    shown: () => open,
    show: (path: string) => {
      open = path;
    },
  };
};

export type TransferStore = ReturnType<typeof createTransferStore>;
