import { useRef, useState } from "react";

import { consoleOf } from "../console/interactive.ts";
import { useLogLook } from "../console/LogView.tsx";
import { ProjectIcon } from "../projects/ProjectIcon.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardBody, CardHeader } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { CopyableId } from "../ui/CopyButton.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Imprime } from "../ui/Imprime.tsx";
import { Meter } from "../ui/Meter.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { cardOf } from "../units/card.ts";
import { KindTile, StateBadge, StatePill, isRunning } from "../units/UnitState.tsx";
import { projects, type Project, type Sample } from "./samples.ts";

function Reading({ label, value }: { readonly label: string; readonly value: number }) {
  return (
    <span data-reading="">
      <span className="text-muted-foreground">{label}</span>
      <Meter
        value={value}
        max={100}
        label={label}
        className="bg-foreground/25 max-lg:in-[[data-server]]:hidden"
      />
      <span className="tabular-nums">{value}%</span>
    </span>
  );
}

export function Inspect({
  consoleOpen = false,
  sample,
  project,
  close,
}: {
  readonly consoleOpen?: boolean;
  readonly sample: Sample;
  readonly project: Project;
  readonly close: () => void;
}) {
  const { unit, cpu, memory } = sample;
  const mobile = useIsMobile();
  const { wrap } = useLogLook();
  const mode = consoleOf(unit);
  return (
    <Dialog
      open
      onClose={close}
      title={unit.name}
      description={
        consoleOpen ? `Simulated ${mode.label.toLowerCase()}` : "Simulated server details"
      }
      footer={
        <Button data-autofocus="" onClick={close}>
          Done
        </Button>
      }
    >
      <div className="grid grid-cols-1 gap-4">
        <Imprime
          projectId={project.id}
          className="flex items-center gap-2 rounded-lg p-4 text-sm font-semibold"
        >
          <ProjectIcon look={project.look} />
          {project.name}
        </Imprime>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          {mobile ? <StatePill unit={unit} /> : <StateBadge unit={unit} />}
          <CopyableId id={unit.id} />
        </div>
        {consoleOpen ? (
          <pre
            className={cn(
              "min-w-0 overflow-x-auto rounded-lg bg-background p-3 text-xs",
              wrap && "wrap-anywhere whitespace-pre-wrap",
            )}
          >
            {unit.runtime.cause ??
              (isRunning(unit)
                ? "Process started.\nListening for connections."
                : "No output for this server.")}
          </pre>
        ) : isRunning(unit) ? (
          <>
            <Reading label="CPU" value={cpu} />
            <Reading label="RAM" value={memory} />
          </>
        ) : (
          <p className="text-sm text-muted-foreground">No current resource readings.</p>
        )}
      </div>
    </Dialog>
  );
}

function ServerRow({ sample, open }: { readonly sample: Sample; readonly open: () => void }) {
  const { unit, cpu, memory } = sample;
  const { highlight } = cardOf(unit);
  return (
    <li data-server="" className={highlight ?? "hover:bg-muted"}>
      <button
        type="button"
        className="flex min-w-0 items-center gap-2 text-left outline-none"
        aria-haspopup="dialog"
        onClick={open}
      >
        <KindTile unit={unit} />
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold wrap-anywhere">{unit.name}</span>
        </span>
        <StateBadge unit={unit} />
      </button>
      {isRunning(unit) ? (
        <>
          <Reading label="CPU" value={cpu} />
          <Reading label="RAM" value={memory} />
        </>
      ) : (
        <span className="col-span-2 text-right text-xs text-muted-foreground">No readings</span>
      )}
      <Icon name="chevronRight" className="text-muted-foreground" />
    </li>
  );
}

function ServerList({ project }: { readonly project: Project }) {
  const filter = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [selected, select] = useState<Sample | null>(null);
  const visible = project.servers.filter(({ unit }) =>
    unit.name.includes(query.toLowerCase().trim()),
  );
  const [first] = visible;
  return (
    <Card>
      <CardHeader
        title="Servers"
        count={visible.length}
        actions={
          project.servers.length === 0 ? undefined : (
            <div data-filter="" ref={filter}>
              <QuickFilter
                className="w-full"
                label="Filter servers"
                placeholder="Filter"
                value={query}
                onChange={setQuery}
                onOpenFirst={() => {
                  if (first) select(first);
                }}
              />
            </div>
          )
        }
      />
      {project.servers.length === 0 ? (
        <EmptyState icon="server" title="No servers yet">
          The {project.name} project is empty.
        </EmptyState>
      ) : visible.length === 0 ? (
        <EmptyState
          icon="search"
          title="No matching servers"
          action={
            <Button
              onClick={() => {
                setQuery("");
                filter.current?.querySelector("input")?.focus();
              }}
            >
              Clear filter
            </Button>
          }
        />
      ) : (
        <ul className="divide-y">
          {visible.map((sample) => (
            <ServerRow key={sample.unit.id} sample={sample} open={() => select(sample)} />
          ))}
        </ul>
      )}
      {selected === null ? null : (
        <Inspect project={project} sample={selected} close={() => select(null)} />
      )}
    </Card>
  );
}

export function Preview({
  project,
  onChange,
}: {
  readonly project: Project;
  readonly onChange: (next: Project) => void;
}) {
  return (
    <div data-preview="">
      <div className="grid content-start gap-4">
        <Card>
          <CardHeader title="Projects" />
          <CardBody className="grid gap-1">
            {projects.map((p) => (
              <button
                type="button"
                key={p.id}
                aria-pressed={p.id === project.id}
                className="flex min-h-11 items-center gap-2.5 rounded-lg px-2 text-sm font-medium focus-ring hover:bg-muted aria-pressed:bg-accent"
                onClick={() => onChange(p)}
              >
                <ProjectIcon look={p.look} />
                {p.name}
                <span className="ml-auto text-xs text-muted-foreground tabular-nums">
                  {p.servers.length}
                </span>
              </button>
            ))}
          </CardBody>
        </Card>
        <p className="hidden px-1 text-sm leading-relaxed text-muted-foreground md:block">
          Open a server to inspect its state. Try observability for a long name and a halted server,
          or auth for an empty project.
        </p>
      </div>
      <ServerList key={project.id} project={project} />
    </div>
  );
}
