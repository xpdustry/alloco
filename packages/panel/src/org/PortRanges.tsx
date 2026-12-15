import { useQueries, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapabilities, useCapability, type Capability } from "../api/capabilities.ts";
import { orgsQuery, portsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { useSetPortRanges } from "../api/network.ts";
import { useAddPortRange, useReleasePortRange } from "../api/orgAdmin.ts";
import { answered, type Failure, type RemoteData, remoteOf } from "../api/remote.ts";
import { usePinned } from "../api/seen.ts";
import { useOrgUnits } from "../projects/orgUnits.ts";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Bar } from "../ui/Usage.tsx";
import { FormDialog } from "./FormDialog.tsx";
import { PortLanes } from "./PortLanes.tsx";
import {
  draftChanged,
  draftRanges,
  laneOf,
  laneProblem,
  spanOf,
  strandedPorts,
  type Lane,
  type Neighbour,
  type Span,
} from "./portMap.ts";
import { PortMap } from "./PortMap.tsx";
import {
  boundOf,
  MAX_PORT,
  rangeLabel,
  rangeProblem,
  rangesOf,
  rangeWords,
  readsOf,
  sizeOf,
  typedRange,
  usedIn,
} from "./ports.ts";

type Organisation = Schemas["Organisation"];
type PortRange = Schemas["PortRange"];

function PortInput({
  id,
  hint,
  invalid,
  placeholder,
  value,
  onChange,
}: {
  readonly id: string;
  readonly hint?: string | undefined;
  readonly invalid?: boolean;
  readonly placeholder: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Input
      id={id}
      type="number"
      inputMode="numeric"
      min="1"
      max={MAX_PORT}
      placeholder={placeholder}
      aria-describedby={hint}
      aria-invalid={invalid === true || undefined}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

export function AddRangeDialog({
  org,
  onClose,
}: {
  readonly org: string;
  readonly onClose: () => void;
}) {
  const add = useAddPortRange(org);
  const [fromText, setFrom] = useState("");
  const [toText, setTo] = useState("");
  const [multiple, setMultiple] = useState(false);
  const end = multiple ? toText : "";
  const range = multiple && !end.trim() ? null : typedRange(fromText, end);
  const error = rangeProblem(fromText, end);
  return (
    <FormDialog
      title="Add public ports"
      description="Only this organisation can publish the ports you assign here."
      submitLabel={multiple ? "Add range" : "Add port"}
      pending={add.isPending}
      ready={range !== null}
      error={add.error}
      onSubmit={() => {
        if (range !== null) add.mutate(range, { onSuccess: onClose });
      }}
      onClose={onClose}
    >
      <div
        role="group"
        aria-label="Allocation"
        className="flex gap-1 pointer-coarse:[&_button]:min-h-10"
      >
        <Button
          type="button"
          size="sm"
          aria-pressed={!multiple}
          variant={multiple ? "ghost" : "secondary"}
          onClick={() => setMultiple(false)}
        >
          Single port
        </Button>
        <Button
          type="button"
          size="sm"
          aria-pressed={multiple}
          variant={multiple ? "secondary" : "ghost"}
          onClick={() => setMultiple(true)}
        >
          Range
        </Button>
      </div>
      <div className={multiple ? "grid gap-4 sm:grid-cols-2" : ""}>
        <Field label={multiple ? "Start port" : "Port"} error={error}>
          {(id, hint) => (
            <PortInput
              id={id}
              hint={hint}
              invalid={error !== null}
              placeholder="25565"
              value={fromText}
              onChange={setFrom}
            />
          )}
        </Field>
        {multiple ? (
          <Field label="End port">
            {(id, hint) => (
              <PortInput id={id} hint={hint} placeholder="25580" value={toText} onChange={setTo} />
            )}
          </Field>
        ) : null}
      </div>
    </FormDialog>
  );
}

function ReleaseRangeDialog({
  org,
  range,
  onClose,
}: {
  readonly org: string;
  readonly range: PortRange;
  readonly onClose: () => void;
}) {
  const release = useReleasePortRange(org);
  return (
    <ConfirmDialog
      title={`Release ${rangeWords(range)}?`}
      confirmLabel="Release"
      pending={release.isPending}
      error={release.error}
      onClose={onClose}
      onConfirm={() => release.mutate(range.id, { onSuccess: onClose })}
    >
      Servers in this organisation will no longer be able to publish ports in this range. Release is
      blocked if any port is currently in use.
    </ConfirmDialog>
  );
}

interface Published {
  readonly ports: ReadonlyArray<number>;
  readonly claims: ReadonlyArray<{
    readonly hostPort: number;
    readonly protocol: Schemas["Protocol"];
  }>;
  readonly complete: boolean;
  readonly failure: Failure | null;
}

const DENIED_PORTS: RemoteData<ReadonlyArray<Schemas["UnitPort"]>> = { state: "empty", data: [] };
const CHECKING_PORTS: RemoteData<ReadonlyArray<Schemas["UnitPort"]>> = { state: "loading" };

export const usePublished = (org: string): Published => {
  const { projectsRead, rows } = useOrgUnits(org);
  const units = rows.flatMap((row) => row.units ?? []);
  const gates = useCapabilities(
    units.map((unit) => ({ action: "network.read", targets: { scope: `unit:${unit.id}` } })),
  );
  const reads = useQueries({
    queries: units.map((unit, index) => ({
      ...portsQuery(unit.id),
      enabled: gates[index]?.allowed === true,
      retry: false,
    })),
    combine: (results) =>
      results.map((result, index): RemoteData<ReadonlyArray<Schemas["UnitPort"]>> => {
        const gate = gates[index];
        if (gate?.state === "denied") return DENIED_PORTS;
        if (gate?.state === "checking") return CHECKING_PORTS;
        if (gate?.state === "failed") {
          return { state: "failed", error: gate.error, retry: gate.retry };
        }
        return remoteOf(result, (data) => data.ports);
      }),
  });
  const claims = reads.flatMap((read) =>
    (answered(read) ? read.data : []).flatMap(({ hostPort, protocol }) =>
      hostPort === null ? [] : [{ hostPort, protocol }],
    ),
  );
  return {
    ports: claims.map((claim) => claim.hostPort),
    claims,
    ...readsOf([projectsRead, ...rows.map((row) => row.read), ...reads]),
  };
};

function PortsGap({ failure }: { readonly failure: Failure | null }) {
  return failure === null ? null : (
    <ProblemBanner
      className="mx-4 mt-3"
      title="Could not load all server ports"
      hint="Usage counts shown are minimum values until all servers load."
      error={failure.error}
      onRetry={failure.retry}
    />
  );
}

function RangeRow({
  range,
  used,
  complete,
  release,
  onRelease,
}: {
  readonly range: PortRange;
  readonly used: number;
  readonly complete: boolean;
  readonly release: Capability;
  readonly onRelease: () => void;
}) {
  const size = sizeOf(range);
  return (
    <li className="grid grid-cols-range-phone items-center gap-x-2 px-4 py-2 text-xs sm:grid-cols-range sm:gap-x-4 sm:text-sm">
      <span className="flex items-center gap-2 font-mono">
        <span aria-hidden className="size-2 shrink-0 rounded-full bg-addr-port" />
        {rangeLabel(range)}
      </span>
      <Bar part={used / size} className="hidden sm:block" />
      <span className="text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums">
        <span className="text-foreground">{boundOf(used, complete)}</span> of {size} used
      </span>
      <GatedButton
        gate={release}
        size="icon-sm"
        variant="ghost"
        className="text-muted-foreground hover:text-destructive pointer-coarse:size-10"
        aria-label={`Release ${rangeWords(range)}`}
        onClick={onRelease}
      >
        <Icon name="trash" />
      </GatedButton>
    </li>
  );
}

const useNodeRanges = (organisation: Organisation, draft: ReadonlyArray<Span> | null) => {
  // oxlint-disable-next-line alloco/no-empty-query-fallback -- other organisations' ranges only warn of an overlap early; the node refuses one itself (`port_range_overlap`).
  const listed = useQuery(orgsQuery).data?.organisations ?? [];
  const everyone = listed.some((each) => each.id === organisation.id)
    ? listed
    : [...listed, organisation];
  return {
    sets: everyone.map((each) => ({
      org: each.id,
      ranges: each.id === organisation.id ? (draft ?? organisation.portRanges) : each.portRanges,
    })),
    names: new Map(everyone.map((each) => [each.id, each.name])),
    neighbours: everyone.flatMap((each) =>
      each.id === organisation.id ? [] : each.portRanges.map((span) => ({ name: each.name, span })),
    ),
  };
};

const lanesOf = (ranges: ReadonlyArray<Span>) =>
  ranges.toSorted((a, b) => a.fromPort - b.fromPort).map(laneOf);

const savable = (
  lanes: ReadonlyArray<Lane>,
  original: ReadonlyArray<Span>,
  neighbours: ReadonlyArray<Neighbour>,
  used: ReadonlyArray<number>,
) =>
  draftChanged(lanes, original) &&
  lanes.every((_, index) => laneProblem(lanes, index, neighbours) === null) &&
  strandedPorts(lanes, used).length === 0;

function RangeList({
  org,
  ranges,
  published,
}: {
  readonly org: string;
  readonly ranges: ReadonlyArray<PortRange>;
  readonly published: Published;
}) {
  const release = useCapability({ action: "org.releasePortRange", targets: { org } });
  const [releasing, setReleasing] = useState<PortRange | null>(null);
  if (ranges.length === 0) {
    return (
      <EmptyState icon="globe" title="No public port ranges">
        Servers can still serve HTTP traffic through configured domains.
      </EmptyState>
    );
  }
  return (
    <>
      <ul aria-label="Port ranges" className="divide-y divide-border/60 border-t py-1">
        {ranges.map((range) => (
          <RangeRow
            key={range.id}
            range={range}
            used={usedIn(range, published.ports)}
            complete={published.complete}
            release={release}
            onRelease={() => setReleasing(range)}
          />
        ))}
      </ul>
      {releasing === null ? null : (
        <ReleaseRangeDialog org={org} range={releasing} onClose={() => setReleasing(null)} />
      )}
    </>
  );
}

function DraftEditor({
  organisation,
  lanes,
  ranges,
  neighbours,
  used,
  onLanes,
  onReset,
  onDone,
}: {
  readonly organisation: Organisation;
  readonly lanes: ReadonlyArray<Lane>;
  readonly ranges: ReadonlyArray<Span>;
  readonly neighbours: ReadonlyArray<Neighbour>;
  readonly used: ReadonlyArray<number>;
  readonly onLanes: (lanes: ReadonlyArray<Lane>) => void;
  readonly onReset: () => void;
  readonly onDone: () => void;
}) {
  const save = useSetPortRanges(organisation.id);
  // Pins the organisation revision on mount so concurrent edits fail with 409 instead of overwriting.
  const pinned = usePinned(organisation);
  const reset = () => {
    pinned.rebase(organisation);
    onReset();
  };
  const busy = save.isPending;
  const next =
    savable(lanes, ranges, neighbours, used) && !pinned.moved ? draftRanges(lanes) : null;
  return (
    <>
      <div className="px-4 empty:hidden">
        <ChangedSince moved={pinned.moved} onRestart={reset} />
      </div>
      <PortLanes
        lanes={lanes}
        original={ranges}
        neighbours={neighbours}
        used={used}
        onLanes={onLanes}
      />
      <ProblemBanner className="mx-4 mb-3" error={save.error} />
      <div className="flex flex-wrap justify-end gap-2 border-t px-4 py-3 pointer-coarse:[&_button]:min-h-10">
        <Button
          variant="ghost"
          size="sm"
          className="mr-auto"
          disabled={(!draftChanged(lanes, ranges) && !pinned.moved) || busy}
          onClick={reset}
        >
          <Icon name="refresh" />
          Reset
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={onDone}>
          Cancel
        </Button>
        <Button
          variant="default"
          size="sm"
          disabled={next === null}
          loading={busy}
          onClick={() => {
            if (next !== null) {
              save.mutate(
                {
                  ranges: next.map(({ fromPort, toPort }) => ({ fromPort, toPort })),
                  revision: pinned.revision,
                },
                { onSuccess: onDone },
              );
            }
          }}
        >
          Save ranges
        </Button>
      </div>
    </>
  );
}

function UsedTotal({
  ranges,
  published,
}: {
  readonly ranges: ReadonlyArray<PortRange>;
  readonly published: Published;
}) {
  const { total, used } = rangesOf(ranges, published.ports);
  return ranges.length > 1 ? (
    <span className="text-xs text-muted-foreground tabular-nums">
      <span className="text-foreground">{boundOf(used, published.complete)}</span> of {total} used
    </span>
  ) : null;
}

export function PortRangesCard({ organisation }: { readonly organisation: Organisation }) {
  const org = organisation.id;
  const [adding, setAdding] = useState(false);
  const add = useCapability({ action: "org.addPortRange", targets: { org } });
  const edit = useCapability({ action: "org.setPortRanges", targets: { org } });
  const published = usePublished(org);
  const [editing, setEditing] = useState<{ readonly lanes: ReadonlyArray<Lane> } | null>(null);
  const lanes = editing?.lanes ?? null;
  const draft = lanes?.flatMap((lane) => spanOf(lane) ?? []) ?? null;
  const node = useNodeRanges(organisation, draft);
  const { ranges } = rangesOf(organisation.portRanges, published.ports);
  const open = () => setEditing({ lanes: lanesOf(ranges) });
  return (
    <Card>
      <CardHeader
        title={
          <>
            Public ports <UsedTotal ranges={ranges} published={published} />
          </>
        }
        stack={lanes === null}
        actions={
          lanes === null ? (
            <>
              <GatedButton
                gate={add}
                size="sm"
                className="pointer-coarse:min-h-10"
                onClick={() => setAdding(true)}
              >
                <Icon name="plus" />
                Add ports
              </GatedButton>
              <GatedButton gate={edit} size="sm" className="pointer-coarse:min-h-10" onClick={open}>
                <Icon name="edit" />
                Edit ports
              </GatedButton>
            </>
          ) : undefined
        }
      />
      {adding ? <AddRangeDialog org={org} onClose={() => setAdding(false)} /> : null}
      <PortMap
        className="px-4 pt-4 pb-3"
        own={org}
        sets={node.sets}
        names={node.names}
        used={published.ports}
        complete={edit.allowed}
      />
      <PortsGap failure={published.failure} />
      {editing === null ? (
        <RangeList org={org} ranges={ranges} published={published} />
      ) : (
        <DraftEditor
          organisation={organisation}
          lanes={editing.lanes}
          ranges={ranges}
          neighbours={node.neighbours}
          used={published.ports}
          onLanes={(next) => setEditing({ lanes: next })}
          onReset={open}
          onDone={() => setEditing(null)}
        />
      )}
    </Card>
  );
}
