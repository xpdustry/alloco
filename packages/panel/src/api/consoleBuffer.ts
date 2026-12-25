import { Console } from "@alloco/contract";
import * as Schema from "effect/Schema";

type Line = Console.ConsoleLine;
type Frame = Console.ConsoleServerFrame;
type Output = Console.ConsoleOutput;

interface Keep {
  readonly lines: number;
  readonly text: number;
}

/** What a console holds while someone follows its newest line. `text` counts UTF-16 code units. */
const TAIL: Keep = { lines: 5000, text: 4 * 1024 * 1024 };
/** What it holds while someone reads back. */
export const HISTORY: Keep = { lines: 20_000, text: 16 * 1024 * 1024 };
export const OLDER_PAGE = 1000;
const MAX_HOLES = 64;
const MAX_GAPS = 16;

const Hole = Schema.Struct({
  from: Schema.Finite,
  to: Schema.Finite,
  state: Schema.Literals(["loading", "retrying", "pruned", "skipped"]),
});
export type Hole = typeof Hole.Type;

/** `start` is the oldest line the node keeps, and `capped` is the most this browser holds. */
const Older = Schema.Literals(["more", "loading", "failed", "start", "capped"]);
export type Older = typeof Older.Type;

const Closed = Schema.Literals(["expired", "forbidden"]);
export type Closed = typeof Closed.Type;

export const ConsoleBuffer = Schema.Struct({
  lines: Schema.Array(Schema.toType(Console.ConsoleLine)),
  /** Ranges still being read back, oldest first. */
  gaps: Schema.Array(Hole),
  /** Ranges that will not be read. */
  lost: Schema.Array(Hole),
  older: Older,
  readsBack: Schema.Boolean,
  /** Goes up when the node numbers its lines from the start again. */
  stream: Schema.Finite,
  /** How often the console has tried to reconnect. 0 while it is connected. */
  attempt: Schema.Finite,
  ready: Schema.Boolean,
  closed: Schema.NullOr(Closed),
});
export type ConsoleBuffer = typeof ConsoleBuffer.Type;

export const EMPTY: ConsoleBuffer = {
  lines: [],
  gaps: [],
  lost: [],
  older: "more",
  readsBack: false,
  stream: 0,
  attempt: 0,
  ready: false,
  closed: null,
};

const within = (lines: ReadonlyArray<Line>, keep: Keep): ReadonlyArray<Line> => {
  let start = Math.max(0, lines.length - keep.lines);
  let text = 0;
  for (let index = lines.length - 1; index >= start; index -= 1) {
    text += lines[index]?.text.length ?? 0;
    if (text > keep.text) {
      start = index + 1;
      break;
    }
  }
  return start === 0 ? lines : lines.slice(start);
};

const continues = (lines: ReadonlyArray<Line>, added: ReadonlyArray<Line>) => {
  let last = lines.at(-1)?.seq ?? -1;
  return added.every(({ seq }) => {
    const follows = seq > last;
    last = seq;
    return follows;
  });
};

const merged = (lines: ReadonlyArray<Line>, added: ReadonlyArray<Line>): ReadonlyArray<Line> =>
  continues(lines, added)
    ? [...lines, ...added]
    : [...new Map([...lines, ...added].map((line) => [line.seq, line])).values()].toSorted(
        (a, b) => a.seq - b.seq,
      );

const withLines = (buffer: ConsoleBuffer, lines: ReadonlyArray<Line>): ConsoleBuffer => {
  const oldest = lines[0]?.seq ?? 0;
  const dropsStart = buffer.older === "start" && oldest > (buffer.lines[0]?.seq ?? 0);
  return {
    ...buffer,
    lines,
    lost: buffer.lost.filter(({ to }) => to >= oldest - 1).slice(-MAX_HOLES),
    older: dropsStart ? (buffer.readsBack ? "capped" : "more") : buffer.older,
  };
};

const withAdded = (buffer: ConsoleBuffer, added: ReadonlyArray<Line>) =>
  added.length === 0
    ? buffer
    : withLines(buffer, within(merged(buffer.lines, added), buffer.readsBack ? HISTORY : TAIL));

const skipped = ({ from, to }: Pick<Hole, "from" | "to">): Hole => ({ from, to, state: "skipped" });

const withGap = (buffer: ConsoleBuffer, { from, to }: Pick<Hole, "from" | "to">): ConsoleBuffer => {
  const first = Math.max(from, to - TAIL.lines + 1);
  const over = Math.max(0, buffer.gaps.length + 1 - MAX_GAPS);
  return {
    ...buffer,
    gaps: [...buffer.gaps.slice(over), { from: first, to, state: "loading" }],
    lost: [
      ...buffer.lost,
      ...buffer.gaps.slice(0, over).map(skipped),
      ...(buffer.readsBack && first > from ? [skipped({ from, to: first - 1 })] : []),
    ],
  };
};

export const received =
  (frames: ReadonlyArray<Frame>) =>
  (buffer: ConsoleBuffer): ConsoleBuffer => {
    const gapped = frames.reduce(
      (held, frame) => (frame.type === "gap" ? withGap(held, frame) : held),
      buffer,
    );
    const next = withAdded(
      gapped,
      frames.flatMap((frame) =>
        frame.type === "line"
          ? [{ seq: frame.seq, at: frame.at, stream: frame.stream, text: frame.text }]
          : [],
      ),
    );
    return frames.some(({ type }) => type === "ready")
      ? { ...next, ready: true, attempt: 0 }
      : next;
  };

/** The line to resume after: a new connection replays every range that is still missing. */
export const cursorOf = ({ lines, gaps }: ConsoleBuffer): number | undefined => {
  const last = lines.at(-1)?.seq;
  const before = gaps.map(({ from }) => from - 1);
  return last === undefined && before.length === 0
    ? undefined
    : Math.min(last ?? Infinity, ...before);
};

export const reopened = (buffer: ConsoleBuffer): ConsoleBuffer => {
  const after = cursorOf(buffer) ?? 0;
  return { ...buffer, gaps: [], lost: buffer.lost.filter(({ to }) => to <= after) };
};

export const disconnected = (buffer: ConsoleBuffer): ConsoleBuffer => ({
  ...buffer,
  attempt: buffer.attempt + 1,
});

export const closedBy =
  (reason: Closed) =>
  (buffer: ConsoleBuffer): ConsoleBuffer => ({
    ...EMPTY,
    stream: buffer.stream,
    older: "start",
    closed: reason,
  });

export const restarted = ({ stream, attempt }: ConsoleBuffer): ConsoleBuffer => ({
  ...EMPTY,
  stream: stream + 1,
  attempt,
});

export const gapTo = ({ gaps }: ConsoleBuffer, to: number) => gaps.find((gap) => gap.to === to);

export const gapFailed =
  (to: number) =>
  (buffer: ConsoleBuffer): ConsoleBuffer => ({
    ...buffer,
    gaps: buffer.gaps.map((gap) => (gap.to === to ? { ...gap, state: "retrying" } : gap)),
  });

const prunedIn = ({ from, to }: Hole, { oldestSeq, truncated }: Output): ReadonlyArray<Hole> => {
  const end = Math.min(to, (oldestSeq ?? to + 1) - 1);
  return (truncated || oldestSeq === null || oldestSeq > from) && end >= from
    ? [{ from, to: end, state: "pruned" }]
    : [];
};

export const gapRead =
  (to: number, output: Output) =>
  (buffer: ConsoleBuffer): ConsoleBuffer => {
    const read = gapTo(buffer, to);
    if (read === undefined) return buffer;
    const last = output.lines.at(-1)?.seq ?? to;
    return withAdded(
      {
        ...buffer,
        gaps: buffer.gaps.flatMap((gap): ReadonlyArray<Hole> => {
          if (gap !== read) return [gap];
          return last >= to ? [] : [{ from: last + 1, to, state: "loading" }];
        }),
        lost: [...buffer.lost, ...prunedIn(read, output)],
      },
      output.lines,
    );
  };

export const olderAsked = (buffer: ConsoleBuffer): ConsoleBuffer => {
  const { lines, older } = buffer;
  const oldest = lines[0]?.seq;
  if (oldest === undefined || (older !== "more" && older !== "failed")) return buffer;
  if (oldest <= 1) return { ...buffer, older: "start" };
  if (lines.length >= HISTORY.lines) return { ...buffer, older: "capped" };
  return { ...buffer, older: "loading", readsBack: true };
};

export const olderFailed = (buffer: ConsoleBuffer): ConsoleBuffer => ({
  ...buffer,
  older: "failed",
});

export const olderRead =
  (limit: number, output: Output) =>
  (buffer: ConsoleBuffer): ConsoleBuffer => {
    const next = withAdded(buffer, output.lines);
    const first = output.lines[0]?.seq;
    const isCut = first !== undefined && next.lines[0]?.seq !== first;
    const isStart = output.lines.length < limit || (first ?? 1) <= 1;
    const isFull = isCut || (!isStart && next.lines.length >= HISTORY.lines);
    return { ...next, older: isFull ? "capped" : isStart ? "start" : "more" };
  };

/** Lets go of the lines read back, down to what a followed console holds. */
export const tailKept = (buffer: ConsoleBuffer): ConsoleBuffer => {
  if (!buffer.readsBack) return buffer;
  const lines = within(buffer.lines, TAIL);
  const isWhole = lines === buffer.lines && buffer.older !== "loading";
  return {
    ...withLines({ ...buffer, readsBack: false }, lines),
    older: isWhole ? buffer.older : "more",
  };
};

export const holesOf = ({ gaps, lost }: ConsoleBuffer): ReadonlyArray<Hole> =>
  [...lost, ...gaps].toSorted((a, b) => a.from - b.from).slice(-MAX_HOLES);
