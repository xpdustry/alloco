import { MAX_PORT, portOf, rangeLabel, sizeOf } from "./ports.ts";

export interface Span {
  readonly fromPort: number;
  readonly toPort: number;
}

export const POOL_START = 1024;
const GATEWAY_PORTS: ReadonlyArray<number> = [80, 443];
const RESERVED_WEIGHT = 3;
export const NEW_RANGE_SIZE = 100;

export const possessive = (name: string) => (name.endsWith("s") ? `${name}'` : `${name}'s`);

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

export interface Placed extends Piece {
  readonly left: number;
  readonly width: number;
}

const weightOf = (piece: Span) => 1 + Math.log10(sizeOf(piece));

/** Allocates bar width logarithmically (1 + log10(size)) for pool pieces so narrow ranges remain visible beside 60,000 free ports. */
export const placePieces = (pieces: ReadonlyArray<Piece>): ReadonlyArray<Placed> => {
  const reservedSize = POOL_START - 1;
  const inPool = pieces.filter((piece) => piece.fromPort >= POOL_START);
  const poolWeight = inPool.reduce((sum, piece) => sum + weightOf(piece), 0);
  const total = RESERVED_WEIGHT + poolWeight;
  let at = RESERVED_WEIGHT / total;
  return pieces.map((piece): Placed => {
    if (piece.fromPort < POOL_START) {
      const scale = RESERVED_WEIGHT / total / reservedSize;
      return { ...piece, left: (piece.fromPort - 1) * scale, width: sizeOf(piece) * scale };
    }
    const width = weightOf(piece) / total;
    const left = at;
    at += width;
    return { ...piece, left, width };
  });
};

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

export const offsetIn = (piece: Span, port: number) => (port - piece.fromPort) / sizeOf(piece);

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

const joined = (spans: ReadonlyArray<Span>): ReadonlyArray<Span> => {
  const out: Array<Span> = [];
  for (const span of byStart(spans)) {
    const last = out.at(-1);
    if (last !== undefined && span.fromPort <= last.toPort + 1) {
      out[out.length - 1] = { ...last, toPort: Math.max(last.toPort, span.toPort) };
    } else {
      out.push(span);
    }
  }
  return out;
};

export const freeSpans = (
  ranges: ReadonlyArray<Span>,
  taken: ReadonlyArray<number>,
): ReadonlyArray<Span> => {
  const busy = runsOf(taken);
  const free: Array<Span> = [];
  for (const range of byStart(ranges)) {
    let at = range.fromPort;
    for (const run of busy) {
      if (run.toPort < at || run.fromPort > range.toPort) continue;
      if (run.fromPort > at) free.push({ fromPort: at, toPort: run.fromPort - 1 });
      at = run.toPort + 1;
    }
    if (at <= range.toPort) free.push({ fromPort: at, toPort: range.toPort });
  }
  return joined(free);
};

export const spansWords = (spans: ReadonlyArray<Span>, max = 3) => {
  const shown = spans.slice(0, max).map(rangeLabel).join(", ");
  return spans.length > max ? `${shown} and ${spans.length - max} more` : shown;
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
  readonly from: string;
  readonly to: string;
}

export const laneOf = (span: Span, key: number): Lane => ({
  key,
  from: String(span.fromPort),
  to: String(span.toPort),
});

export const spanOf = (lane: Lane): Span | null => {
  const fromPort = portOf(lane.from);
  const toPort = portOf(lane.to);
  return fromPort === null || toPort === null || fromPort > toPort ? null : { fromPort, toPort };
};

export interface Neighbour {
  readonly name: string | null;
  readonly span: Span;
}

export interface LaneProblem {
  readonly message: string;
  readonly fix: Span | null;
}

const reasonOf = (
  lanes: ReadonlyArray<Lane>,
  index: number,
  span: Span,
  neighbours: ReadonlyArray<Neighbour>,
): string | null => {
  const gateway = GATEWAY_PORTS.filter((port) => holds(span, port));
  if (gateway.length > 0) return `Reserved by the gateway (${gateway.join(" and ")}).`;
  const other = neighbours.find((neighbour) => overlaps(neighbour.span, span));
  if (other !== undefined) {
    return other.name === null
      ? "Overlaps another organisation's port range."
      : `Overlaps ${possessive(other.name)} range (${rangeLabel(other.span)}).`;
  }
  const own = lanes
    .slice(0, index)
    .map(spanOf)
    .find((earlier) => earlier !== null && overlaps(earlier, span));
  return own === undefined || own === null ? null : `Overlaps range ${rangeLabel(own)}.`;
};

export const laneProblem = (
  lanes: ReadonlyArray<Lane>,
  index: number,
  neighbours: ReadonlyArray<Neighbour>,
): LaneProblem | null => {
  const lane = lanes[index];
  if (lane === undefined) return null;
  const fromPort = portOf(lane.from);
  const toPort = portOf(lane.to);
  if (fromPort === null || toPort === null) {
    return { message: `Ports must be between 1 and ${MAX_PORT}.`, fix: null };
  }
  if (fromPort > toPort) {
    return { message: "End port must be greater than or equal to start port.", fix: null };
  }
  const span = { fromPort, toPort };
  const message = reasonOf(lanes, index, span, neighbours);
  if (message === null) return null;
  const held = [
    ...neighbours.map((neighbour) => neighbour.span),
    ...lanes.flatMap((other, at) => {
      const taken = at === index ? null : spanOf(other);
      return taken === null ? [] : [taken];
    }),
  ];
  return { message, fix: freeBlock(held, sizeOf(span), fromPort) };
};

export const strandedPorts = (lanes: ReadonlyArray<Lane>, used: ReadonlyArray<number>) => {
  const spans = lanes.flatMap((lane) => {
    const span = spanOf(lane);
    return span === null ? [] : [span];
  });
  return [...new Set(used)].filter((port) => !covers(spans, port)).toSorted((a, b) => a - b);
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
  const middle = span.fromPort + Math.floor((span.toPort - span.fromPort) / 2);
  return [
    { ...lane, to: String(middle) },
    { key, from: String(middle + 1), to: lane.to },
  ];
};

export const putBack = (
  lanes: ReadonlyArray<Lane>,
  original: ReadonlyArray<Span>,
  stranded: ReadonlyArray<number>,
): ReadonlyArray<Lane> => {
  const sorted = byStart(original);
  const holdsStranded = (span: Span) => stranded.some((port) => holds(span, port));
  const restored = lanes.map((lane) => {
    const was = sorted[lane.key];
    return was !== undefined && holdsStranded(was) ? laneOf(was, lane.key) : lane;
  });
  const missing = sorted.flatMap((span, key) =>
    holdsStranded(span) && !lanes.some((lane) => lane.key === key) ? [laneOf(span, key)] : [],
  );
  return [...restored, ...missing].toSorted(
    (a, b) => (portOf(a.from) ?? 0) - (portOf(b.from) ?? 0),
  );
};

export const nextKey = (lanes: ReadonlyArray<Lane>, original: ReadonlyArray<Span>) =>
  Math.max(original.length - 1, ...lanes.map((lane) => lane.key)) + 1;
