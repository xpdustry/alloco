import { plural } from "../ui/format.ts";
import {
  countOf,
  MAX_PORT,
  portOf,
  type PortSpan as Span,
  rangeLabel,
  roomToMax,
  sizedSpan,
  sizeOf,
  sizeProblem,
} from "./portRanges.ts";

export const POOL_START = 1024;
const GATEWAY_PORTS: ReadonlyArray<number> = [80, 443];

const possessive = (name: string) => (name.endsWith("s") ? `${name}'` : `${name}'s`);

const overlaps = (a: Span, b: Span) => a.fromPort <= b.toPort && b.fromPort <= a.toPort;
const holds = (span: Span, port: number) => span.fromPort <= port && port <= span.toPort;
export const covers = (spans: ReadonlyArray<Span>, port: number) =>
  spans.some((span) => holds(span, port));
const byStart = <S extends Span>(spans: ReadonlyArray<S>) =>
  spans.toSorted((a, b) => a.fromPort - b.fromPort);

export interface OrgRanges {
  readonly org: string;
  readonly ranges: ReadonlyArray<Span>;
}

export type PieceKind = "reserved" | "free" | "own" | "other" | "clash";

export interface Piece extends Span {
  readonly kind: PieceKind;
  readonly orgs: ReadonlyArray<string>;
}

const kindOf = (span: Span, orgs: ReadonlyArray<string>, own: string): PieceKind => {
  const gateway = GATEWAY_PORTS.some((port) => holds(span, port));
  if (orgs.length > 1 || (orgs.length === 1 && gateway)) return "clash";
  if (orgs.length === 1) return orgs[0] === own ? "own" : "other";
  return span.toPort < POOL_START ? "reserved" : "free";
};

export const mapPieces = (sets: ReadonlyArray<OrgRanges>, own: string): ReadonlyArray<Piece> => {
  const cuts = new Set([1, POOL_START, MAX_PORT + 1]);
  for (const set of sets) {
    for (const range of set.ranges) {
      cuts.add(Math.max(1, range.fromPort));
      cuts.add(Math.min(MAX_PORT + 1, range.toPort + 1));
    }
  }
  const at = [...cuts].toSorted((a, b) => a - b);
  const pieces: Array<Piece> = [];
  for (const [index, from] of at.entries()) {
    const next = at[index + 1];
    if (next === undefined) break;
    const span = { fromPort: from, toPort: next - 1 };
    const orgs = sets
      .filter((set) => set.ranges.some((range) => overlaps(range, span)))
      .map((set) => set.org);
    const kind = kindOf(span, orgs, own);
    const previous = pieces.at(-1);
    const joins =
      previous !== undefined &&
      previous.kind === kind &&
      (kind === "reserved" || kind === "free" || kind === "clash") &&
      previous.orgs.join() === orgs.join();
    if (joins) pieces[pieces.length - 1] = { ...previous, toPort: span.toPort };
    else pieces.push({ ...span, kind, orgs });
  }
  return pieces;
};

export const rangeWeight = (span: Span) => 1 + Math.log10(sizeOf(span));

export const placeWithin = (piece: Span, run: Span) => ({
  left: (run.fromPort - piece.fromPort) / sizeOf(piece),
  width: sizeOf(run) / sizeOf(piece),
});

export interface HintView {
  readonly own: string;
  readonly nameOf: (org: string) => string;
  readonly used: ReadonlyArray<number>;
  readonly complete: boolean;
}

const count = (value: number) => value.toLocaleString("en-GB");

const HINTS: Readonly<Record<PieceKind, (piece: Piece, view: HintView) => string>> = {
  own: (piece, view) => {
    // A host port published on both TCP and UDP counts as one used port.
    const inUse = new Set(view.used.filter((port) => holds(piece, port))).size;
    return `${view.nameOf(view.own)}: ${rangeLabel(piece)}, ${count(inUse)} of ${count(sizeOf(piece))} used`;
  },
  other: (piece, view) => `${piece.orgs.map(view.nameOf).join(", ")}: ${rangeLabel(piece)}`,
  clash: (piece, view) =>
    piece.orgs.length > 1
      ? `Overlap (${piece.orgs.map(view.nameOf).join(" and ")}): ${rangeLabel(piece)}`
      : `${view.nameOf(piece.orgs[0] ?? view.own)}: ${rangeLabel(piece)} conflicts with gateway ports`,
  reserved: (piece) => `System ports: ${rangeLabel(piece)}`,
  free: (piece, view) =>
    view.complete
      ? `Unassigned: ${rangeLabel(piece)}, ${count(sizeOf(piece))} ports`
      : `Unassigned or private: ${rangeLabel(piece)}`,
};

export const pieceHint = (piece: Piece, view: HintView) => HINTS[piece.kind](piece, view);

export const runsOf = (ports: ReadonlyArray<number>): ReadonlyArray<Span> => {
  const runs: Array<Span> = [];
  for (const port of new Set(ports.toSorted((a, b) => a - b))) {
    const last = runs.at(-1);
    if (last !== undefined && port === last.toPort + 1) {
      runs[runs.length - 1] = { ...last, toPort: port };
    } else {
      runs.push({ fromPort: port, toPort: port });
    }
  }
  return runs;
};

const gapsOf = (held: ReadonlyArray<Span>): ReadonlyArray<Span> => {
  const blocked = byStart([
    ...held,
    ...GATEWAY_PORTS.map((port) => ({ fromPort: port, toPort: port })),
  ]);
  const gaps: Array<Span> = [];
  let at = POOL_START;
  for (const span of blocked) {
    if (span.toPort < at) continue;
    if (span.fromPort > at) gaps.push({ fromPort: at, toPort: span.fromPort - 1 });
    at = Math.max(at, span.toPort + 1);
  }
  if (at <= MAX_PORT) gaps.push({ fromPort: at, toPort: MAX_PORT });
  return gaps;
};

export const freeBlock = (
  held: ReadonlyArray<Span>,
  size: number,
  from = POOL_START,
): Span | null => {
  const gaps = gapsOf(held);
  const fitting = (start: (gap: Span) => number) =>
    gaps.flatMap((gap) => {
      const at = start(gap);
      return at + size - 1 <= gap.toPort ? [{ fromPort: at, toPort: at + size - 1 }] : [];
    })[0];
  return fitting((gap) => Math.max(gap.fromPort, from)) ?? fitting((gap) => gap.fromPort) ?? null;
};

export interface Lane {
  readonly key: number;
  readonly start: string;
  readonly size: string;
}

export const laneOf = (span: Span, key: number): Lane => ({
  key,
  start: String(span.fromPort),
  size: String(sizeOf(span)),
});

export const spanOf = (lane: Lane): Span | null => sizedSpan(lane.start, lane.size);

export interface Neighbour {
  readonly name: string;
  readonly span: Span;
}

interface Obstacle {
  readonly span: Span;
  readonly overlap: string;
  readonly why: (port: number) => string;
}

export const obstaclesOf = (
  own: ReadonlyArray<Span>,
  neighbours: ReadonlyArray<Neighbour>,
): ReadonlyArray<Obstacle> => [
  ...neighbours.map(({ name, span }) => ({
    span,
    overlap: `Overlaps ${possessive(name)} range ${rangeLabel(span)}.`,
    why: (port: number) => `port ${port} belongs to ${possessive(name)} range`,
  })),
  ...own.map((span) => ({
    span,
    overlap: `Overlaps your range ${rangeLabel(span)}.`,
    why: (port: number) => `port ${port} is in your range ${rangeLabel(span)}`,
  })),
  ...GATEWAY_PORTS.map((port) => ({
    span: { fromPort: port, toPort: port },
    overlap: `Includes port ${port}, which the gateway uses.`,
    why: () => `port ${port} is reserved by the gateway`,
  })),
];

const clashOf = (span: Span, obstacles: ReadonlyArray<Obstacle>) =>
  obstacles.find((obstacle) => overlaps(obstacle.span, span));

const othersOf = (lanes: ReadonlyArray<Lane>, index: number) =>
  lanes.flatMap((other, at) => {
    const span = at === index ? null : spanOf(other);
    return span === null ? [] : [span];
  });

export interface Room {
  readonly size: number;
  readonly why: string;
}

export const roomFrom = (fromPort: number, obstacles: ReadonlyArray<Obstacle>): Room => {
  const inside = obstacles.find(({ span }) => holds(span, fromPort));
  if (inside !== undefined) return { size: 0, why: inside.why(fromPort) };
  const [next] = obstacles
    .filter(({ span }) => span.fromPort > fromPort)
    .toSorted((a, b) => a.span.fromPort - b.span.fromPort);
  return next === undefined
    ? { size: roomToMax(fromPort), why: `${MAX_PORT} is the highest port` }
    : { size: next.span.fromPort - fromPort, why: next.why(next.span.fromPort) };
};

export const laneRoom = (
  lanes: ReadonlyArray<Lane>,
  index: number,
  neighbours: ReadonlyArray<Neighbour>,
): Room | null => {
  const start = portOf(lanes[index]?.start ?? "");
  return start === null ? null : roomFrom(start, obstaclesOf(othersOf(lanes, index), neighbours));
};

export interface SizeLimits {
  readonly min: number;
  readonly max: number | undefined;
  readonly grow: string | null;
  readonly shrink: string;
}

const LEAST = "A range has at least 1 port.";

export const sizeLimits = (
  fromPort: number | null,
  room: Room | null,
  used: ReadonlyArray<number>,
): SizeLimits => {
  if (fromPort === null || room === null) {
    return { min: 1, max: undefined, grow: null, shrink: LEAST };
  }
  const held = used.filter((port) => port >= fromPort && port < fromPort + room.size);
  const least = held.length === 0 ? 1 : Math.max(...held) - fromPort + 1;
  return {
    min: least,
    max: Math.max(room.size, 1),
    grow: `${room.size === 1 ? "Only 1 port fits" : `Up to ${room.size} ports fit`} from ${fromPort}: ${room.why}.`,
    shrink:
      least === 1
        ? LEAST
        : `Port ${fromPort + least - 1} is in use, so this range keeps at least ${plural(least, "port")}.`,
  };
};

export interface LaneFix {
  readonly label: string;
  readonly span: Span;
}

export interface LaneProblem {
  readonly message: string;
  readonly fixes: ReadonlyArray<LaneFix>;
}

const shrinkFix = (fromPort: number, room: Room): ReadonlyArray<LaneFix> =>
  room.size > 0
    ? [
        {
          label: `Shrink to ${plural(room.size, "port")}`,
          span: { fromPort, toPort: fromPort + room.size - 1 },
        },
      ]
    : [];

const keeping = (fixes: ReadonlyArray<LaneFix>, kept: ReadonlyArray<number>) =>
  fixes.filter(({ span }) => kept.every((port) => holds(span, port)));

export const laneProblem = (
  lanes: ReadonlyArray<Lane>,
  index: number,
  neighbours: ReadonlyArray<Neighbour>,
  used: ReadonlyArray<number>,
): LaneProblem | null => {
  const lane = lanes[index];
  if (lane === undefined) return null;
  const others = othersOf(lanes, index);
  const obstacles = obstaclesOf(others, neighbours);
  const start = portOf(lane.start);
  const count = countOf(lane.size);
  const kept =
    start === null || count === null
      ? []
      : used.filter((port) => port >= start && port < start + count && !covers(others, port));
  const span = spanOf(lane);
  if (span === null) {
    const message = sizeProblem(lane.start, lane.size) ?? "Enter a start port.";
    const pastMax = start !== null && count !== null && count > roomToMax(start);
    return {
      message,
      fixes:
        pastMax && start !== null
          ? keeping(shrinkFix(start, roomFrom(start, obstacles)), kept)
          : [],
    };
  }
  const clash = clashOf(span, obstacles);
  if (clash === undefined) return null;
  const move = freeBlock(
    [...neighbours.map((neighbour) => neighbour.span), ...others],
    sizeOf(span),
    span.fromPort,
  );
  return {
    message: clash.overlap,
    fixes: keeping(
      [
        ...shrinkFix(span.fromPort, roomFrom(span.fromPort, obstacles)),
        ...(move === null ? [] : [{ label: `Move to ${rangeLabel(move)}`, span: move }]),
      ],
      kept,
    ),
  };
};

export const strandedPorts = (lanes: ReadonlyArray<Lane>, used: ReadonlyArray<number>) => {
  const spans = lanes.flatMap((lane) => {
    const span = spanOf(lane);
    return span === null ? [] : [span];
  });
  return [...new Set(used)].filter((port) => !covers(spans, port)).toSorted((a, b) => a - b);
};

export const strandedBy = (
  lanes: ReadonlyArray<Lane>,
  original: ReadonlyArray<Span>,
  used: ReadonlyArray<number>,
) => {
  const sorted = byStart(original);
  return [
    ...Map.groupBy(strandedPorts(lanes, used), (port) =>
      sorted.findIndex((span) => holds(span, port)),
    ),
  ].map(([key, ports]) => ({ key, ports, was: sorted[key] ?? null }));
};

export const draftRanges = (lanes: ReadonlyArray<Lane>): ReadonlyArray<Span> | null => {
  const spans = lanes.map(spanOf);
  return spans.every((span) => span !== null) ? byStart(spans) : null;
};

export const draftChanged = (lanes: ReadonlyArray<Lane>, original: ReadonlyArray<Span>) => {
  const draft = draftRanges(lanes);
  const before = byStart(original);
  return (
    draft === null ||
    draft.length !== before.length ||
    draft.some(
      (span, index) =>
        span.fromPort !== before[index]?.fromPort || span.toPort !== before[index]?.toPort,
    )
  );
};

export const splitLane = (lane: Lane, key: number): ReadonlyArray<Lane> => {
  const span = spanOf(lane);
  if (span === null || span.fromPort === span.toPort) return [lane];
  const first = Math.ceil(sizeOf(span) / 2);
  return [
    { ...lane, size: String(first) },
    { key, start: String(span.fromPort + first), size: String(sizeOf(span) - first) },
  ];
};

export const putBack = (
  lanes: ReadonlyArray<Lane>,
  original: ReadonlyArray<Span>,
  stranded: ReadonlyArray<number>,
): ReadonlyArray<Lane> => {
  const sorted = byStart(original);
  const holdsStranded = (span: Span) => stranded.some((port) => holds(span, port));
  const restored = lanes.flatMap((lane) => {
    const was = sorted[lane.key];
    if (was !== undefined) return [holdsStranded(was) ? laneOf(was, lane.key) : lane];
    const span = spanOf(lane);
    const back =
      span !== null &&
      sorted.some(
        (each) =>
          holdsStranded(each) && each.fromPort <= span.fromPort && span.toPort <= each.toPort,
      );
    return back ? [] : [lane];
  });
  const missing = sorted.flatMap((span, key) =>
    holdsStranded(span) && !lanes.some((lane) => lane.key === key) ? [laneOf(span, key)] : [],
  );
  return [...restored, ...missing].toSorted(
    (a, b) => (portOf(a.start) ?? 0) - (portOf(b.start) ?? 0),
  );
};

export const nextKey = (lanes: ReadonlyArray<Lane>, original: ReadonlyArray<Span>) =>
  Math.max(original.length - 1, ...lanes.map((lane) => lane.key)) + 1;

export interface AddDraft {
  readonly start: string;
  readonly span: Span | null;
  readonly next: Span | null;
  readonly problem: string | null;
}

export const addDraft = (
  typed: string | null,
  size: string,
  own: ReadonlyArray<Span>,
  neighbours: ReadonlyArray<Neighbour>,
): AddDraft => {
  const after = Math.max(POOL_START, ...own.map(({ toPort }) => toPort + 1));
  const held = [...own, ...neighbours.map(({ span }) => span)];
  const next = freeBlock(held, countOf(size) ?? 1, after) ?? freeBlock(held, 1, after);
  const start = typed ?? (next === null ? "" : `${next.fromPort}`);
  const span = sizedSpan(start, size);
  const clash = span === null ? undefined : clashOf(span, obstaclesOf(own, neighbours));
  const problem =
    typed === null && start === "" ? null : (sizeProblem(start, size) ?? clash?.overlap ?? null);
  return { start, span, next, problem };
};
