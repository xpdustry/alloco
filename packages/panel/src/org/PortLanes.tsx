import { useRef } from "react";

import { Button } from "../ui/Button.tsx";
import { Input } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import {
  freeBlock,
  laneOf,
  laneProblem,
  NEW_RANGE_SIZE,
  nextKey,
  POOL_START,
  putBack,
  spanOf,
  splitLane,
  strandedPorts,
  type Lane,
  type LaneProblem,
  type Neighbour,
  type Span,
} from "./portMap.ts";
import { MAX_PORT, rangeLabel, sizeOf, usedIn } from "./ports.ts";

function ErrorWithFix({
  message,
  action,
  onAction,
}: {
  readonly message: string;
  readonly action: string | null;
  readonly onAction: () => void;
}) {
  return (
    <p role="alert" className="flex flex-wrap items-center gap-x-2 text-xs text-destructive">
      {message}
      {action === null ? null : (
        <Button variant="link" size="xs" className="h-auto p-0" onClick={onAction}>
          {action}
        </Button>
      )}
    </p>
  );
}

function PortBox({
  label,
  value,
  placeholder,
  invalid,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string;
  readonly invalid: boolean;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Input
      type="number"
      inputMode="numeric"
      min="1"
      max={MAX_PORT}
      aria-label={label}
      aria-invalid={invalid || undefined}
      placeholder={placeholder}
      className="h-8 w-24 font-mono tabular-nums pointer-coarse:h-10"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

function LaneSize({
  span,
  used,
}: {
  readonly span: Span | null;
  readonly used: ReadonlyArray<number>;
}) {
  if (span === null) return null;
  const inUse = usedIn(span, used);
  return (
    <span className="text-xs text-muted-foreground tabular-nums">
      {sizeOf(span).toLocaleString("en-GB")} {sizeOf(span) === 1 ? "port" : "ports"}
      {inUse > 0 ? <span className="text-foreground">, {inUse} used</span> : null}
    </span>
  );
}

function LaneFix({
  problem,
  onFix,
}: {
  readonly problem: LaneProblem | null;
  readonly onFix: (fix: Span) => void;
}) {
  if (problem === null) return null;
  const { fix } = problem;
  return (
    <ErrorWithFix
      message={problem.message}
      action={fix === null ? null : `Use ${rangeLabel(fix)}`}
      onAction={() => {
        if (fix !== null) onFix(fix);
      }}
    />
  );
}

function LaneRow({
  lane,
  index,
  lanes,
  neighbours,
  used,
  onLane,
  onSplit,
  onRemove,
}: {
  readonly lane: Lane;
  readonly index: number;
  readonly lanes: ReadonlyArray<Lane>;
  readonly neighbours: ReadonlyArray<Neighbour>;
  readonly used: ReadonlyArray<number>;
  readonly onLane: (lane: Lane) => void;
  readonly onSplit: () => void;
  readonly onRemove: () => void;
}) {
  const span = spanOf(lane);
  const problem = laneProblem(lanes, index, neighbours);
  const named = span === null ? `range ${index + 1}` : rangeLabel(span);
  return (
    <li className="flex flex-col gap-1.5 px-4 py-2.5" data-lane={index + 1}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
        <span aria-hidden className="size-2 shrink-0 rounded-full bg-addr-port" />
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <PortBox
            label={`Start port of ${named}`}
            value={lane.from}
            invalid={problem !== null}
            onChange={(from) => onLane({ ...lane, from })}
          />
          to
          <PortBox
            label={`End port of ${named}`}
            value={lane.to}
            placeholder={lane.from.trim()}
            invalid={problem !== null}
            onChange={(to) => onLane({ ...lane, to })}
          />
        </span>
        <LaneSize span={span} used={used} />
        <span className="ml-auto flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground pointer-coarse:min-h-10"
            disabled={span === null || sizeOf(span) < 2}
            aria-label={`Split ${named}`}
            onClick={onSplit}
          >
            Split
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground hover:text-destructive pointer-coarse:size-10"
            aria-label={`Remove ${named}`}
            onClick={onRemove}
          >
            <Icon name="close" />
          </Button>
        </span>
      </div>
      <LaneFix problem={problem} onFix={(fix) => onLane(laneOf(fix, lane.key))} />
    </li>
  );
}

const portsWords = (ports: ReadonlyArray<number>) =>
  ports.length > 5
    ? `${ports.slice(0, 5).join(", ")} and ${ports.length - 5} more`
    : ports.join(", ");

export function PortLanes({
  lanes,
  original,
  neighbours,
  used,
  onLanes,
}: {
  readonly lanes: ReadonlyArray<Lane>;
  readonly original: ReadonlyArray<Span>;
  readonly neighbours: ReadonlyArray<Neighbour>;
  readonly used: ReadonlyArray<number>;
  readonly onLanes: (lanes: ReadonlyArray<Lane>) => void;
}) {
  const list = useRef<HTMLOListElement>(null);
  const stranded = strandedPorts(lanes, used);
  const spans = lanes.flatMap((lane) => {
    const span = spanOf(lane);
    return span === null ? [] : [span];
  });
  const after = Math.max(POOL_START, ...spans.map((span) => span.toPort + 1));
  const held = [...neighbours.map((neighbour) => neighbour.span), ...spans];
  const room = freeBlock(held, NEW_RANGE_SIZE, after);
  const append = (from: string, to: string) => {
    onLanes([...lanes, { key: nextKey(lanes, original), from, to }]);
    requestAnimationFrame(() => {
      const first = list.current?.lastElementChild?.querySelector("input");
      first?.focus();
      first?.select();
    });
  };
  const replace = (key: number, next: ReadonlyArray<Lane>) =>
    onLanes(lanes.flatMap((lane) => (lane.key === key ? next : [lane])));
  return (
    <div className="flex flex-col">
      {lanes.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted-foreground">
          No port ranges assigned. Servers in this organisation cannot publish public ports.
        </p>
      ) : (
        <ol ref={list} aria-label="Port range draft" className="divide-y divide-border/60">
          {lanes.map((lane, index) => (
            <LaneRow
              key={lane.key}
              lane={lane}
              index={index}
              lanes={lanes}
              neighbours={neighbours}
              used={used}
              onLane={(next) => replace(lane.key, [next])}
              onSplit={() => replace(lane.key, splitLane(lane, nextKey(lanes, original)))}
              onRemove={() => replace(lane.key, [])}
            />
          ))}
        </ol>
      )}
      <div className="flex flex-col gap-2 px-4 py-2.5">
        {stranded.length > 0 ? (
          <ErrorWithFix
            message={`Ports still in use: ${portsWords(stranded)}.`}
            action="Restore ranges"
            onAction={() => onLanes(putBack(lanes, original, stranded))}
          />
        ) : null}
        <div className="flex flex-wrap gap-2 pointer-coarse:[&_button]:min-h-10">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              const single = freeBlock(held, 1, after);
              append(single === null ? "" : String(single.fromPort), "");
            }}
          >
            <Icon name="plus" />
            Add single port
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="self-start text-muted-foreground"
            disabled={room === null}
            onClick={() => {
              if (room !== null) append(String(room.fromPort), String(room.toPort));
            }}
          >
            <Icon name="plus" />
            Add range
          </Button>
        </div>
      </div>
    </div>
  );
}
