import {
  Activity,
  Box,
  ChevronLeft,
  ChevronRight,
  Funnel,
  Layers,
  LayoutGrid,
  List,
  Search,
  SquareTerminal,
  Users,
} from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { ProjectIcon } from "../projects/ProjectIcon.tsx";
import { AllocoLogo } from "../ui/AllocoLogo.tsx";
import { Button } from "../ui/Button.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Input } from "../ui/Field.tsx";
import { Imprime } from "../ui/Imprime.tsx";
import { Menu } from "../ui/Menu.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { StatusDot } from "../ui/StatusDot.tsx";
import { usageValueTone } from "../ui/Usage.tsx";
import { cardOf } from "../units/card.ts";
import { isRunning, needsAttention, StatePill, unitView } from "../units/UnitState.tsx";
import { Inspect } from "./Preview.tsx";
import { projects, type Project, type Sample } from "./samples.ts";
import { ServerTile } from "./ServerTile.tsx";

const focusSearch = (el: HTMLDivElement | null) => {
  el?.querySelector("input")?.focus();
};
const fleet = projects.flatMap((project) => project.servers.map((sample) => ({ project, sample })));
type Target = (typeof fleet)[number];
const running = ({ unit }: Sample) => isRunning(unit);
const intentionallyStopped = ({ unit }: Sample) =>
  unit.observedState === "stopped" && !needsAttention(unit);
const allStates = { label: "All states", matches: () => true };
const filters = [
  allStates,
  { label: "Attention", matches: ({ unit }: Sample) => needsAttention(unit) },
  { label: "Running", matches: running },
  { label: "Stopped", matches: intentionallyStopped },
];

function Summary({ servers }: { readonly servers: readonly Sample[] }) {
  if (!servers.length) return <p className="text-xs">No servers</p>;
  const live = servers.filter(running).length;
  const issues = servers.filter(({ unit }) => needsAttention(unit)).length;
  const stopped = servers.filter(intentionallyStopped).length;
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
      <span className="inline-flex items-center gap-1.5">
        <StatusDot tone="ok" className="size-1.5" />
        {live + stopped === servers.length ? live : live + " / " + servers.length} running
      </span>
      {issues ? (
        <span className="inline-flex items-center gap-1.5">
          <StatusDot tone="danger" className="size-1.5" />
          {issues} {issues === 1 ? "issue" : "issues"}
        </span>
      ) : stopped ? (
        <span className="inline-flex items-center gap-1.5">
          <StatusDot tone="idle" className="size-1.5" />
          {stopped} stopped
        </span>
      ) : null}
    </div>
  );
}

function Readings({ servers }: { readonly servers: readonly Sample[] }) {
  const live = servers.filter(running);
  // All fixture servers have equal CPU and memory limits.
  return (
    <span data-phone-readings="">
      {(["cpu", "memory"] as const).map((key) => {
        const value = live.length
          ? Math.round(live.reduce((sum, s) => sum + s[key], 0) / live.length)
          : null;
        return (
          <span
            key={key}
            className={value === null ? "text-muted-foreground" : usageValueTone(value / 100)}
          >
            <small>{key === "cpu" ? "CPU" : "RAM"}</small>{" "}
            {value === null ? <span aria-label="No reading">–</span> : value + "%"}
          </span>
        );
      })}
    </span>
  );
}

function ProjectRow({ project, open }: { readonly project: Project; readonly open: () => void }) {
  const { servers } = project;
  const count = servers.filter(running).length;
  const issues = servers.filter(({ unit }) => needsAttention(unit)).length;
  return (
    <li>
      <button type="button" data-phone-row="" className="focus-ring-inset" onClick={open}>
        <ProjectIcon
          look={project.look}
          className="size-9 rounded-xl ring-1 ring-current/15 ring-inset [&_svg]:size-5"
        />
        <span className="grid min-w-0 grid-cols-1 gap-1">
          <strong className="truncate">{project.name}</strong>
          {servers.length ? (
            <span className="flex items-center gap-2 text-2xs tabular-nums">
              <span className="flex h-1.5 max-w-22 min-w-0 flex-1 gap-0.5">
                {servers.map(({ unit }) => (
                  <StatusDot
                    key={unit.id}
                    tone={unitView(unit).tone}
                    className="h-full min-w-0 flex-1"
                  />
                ))}
              </span>
              <span className="shrink-0 whitespace-nowrap">
                <span className="sr-only">Running </span>
                {count} / {servers.length}
              </span>
              {issues ? <span className="sr-only">{issues} issues</span> : null}
            </span>
          ) : (
            <span className="text-2xs text-muted-foreground">No servers</span>
          )}
        </span>
        <Readings servers={servers} />
        <ChevronRight className="size-4 text-muted-foreground" />
      </button>
    </li>
  );
}

function UnitRow({
  sample,
  open,
}: {
  readonly sample: Sample;
  readonly open: (consoleOpen: boolean) => void;
}) {
  const { unit } = sample;
  return (
    <li className={cardOf(unit).highlight} data-phone-server="">
      <button
        type="button"
        data-phone-row=""
        className="focus-ring-inset"
        aria-haspopup="dialog"
        onClick={() => open(false)}
      >
        <ServerTile unit={unit} className="size-7.5 rounded-lg" />
        <span className="grid min-w-0 justify-items-start gap-0.5">
          <strong className="max-w-full truncate">{unit.name}</strong>
          <StatePill
            unit={unit}
            className="max-w-full gap-1 px-1.5 py-0 text-2xs whitespace-normal"
          />
        </span>
        <Readings servers={[sample]} />
      </button>
      <button
        type="button"
        data-phone-terminal=""
        className="focus-ring-inset"
        aria-label={"Console for " + unit.name}
        aria-haspopup="dialog"
        onClick={() => open(true)}
      >
        <SquareTerminal className="size-4.5" />
      </button>
    </li>
  );
}

function Directory({
  project,
  enter,
  inspect,
}: {
  readonly project: Project | undefined;
  readonly enter: (project: Project) => void;
  readonly inspect: (target: Target, consoleOpen: boolean) => void;
}) {
  const [filter, setFilter] = useState<(typeof filters)[number]>(allStates);
  const [grid, setGrid] = useState(false);
  const [search, setSearch] = useState(false);
  const tools = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const visible = projects.filter(
    (p) => filter === allStates || p.servers.some((s) => filter.matches(s)),
  );
  const servers = project?.servers.filter(
    (s) => filter.matches(s) && s.unit.name.includes(query.toLowerCase().trim()),
  );
  const count = servers?.length ?? visible.length;
  const View = grid ? List : LayoutGrid;
  const first = servers?.[0];
  return (
    <>
      <div data-phone-tools="" ref={tools}>
        <h2 className="mr-auto flex items-center gap-1.5 font-heading">
          {project ? "Servers" : "Projects"}{" "}
          <span className="text-xs font-normal text-muted-foreground">{count}</span>
        </h2>
        <Menu
          label="Filter by state"
          align="end"

          trigger={
            <>
              <Funnel />
              {filter.label}
            </>
          }
          entries={filters.map((f) => ({
            key: f.label,
            label: f.label,
            current: f === filter,
            onSelect: () => setFilter(f),
          }))}
        />
        <button
          type="button"
          aria-label={grid ? "List view" : "Grid view"}
          className="focus-ring"
          onClick={() => setGrid(!grid)}
        >
          <View />
        </button>
        {project ? (
          <button
            type="button"
            aria-label="Search servers"
            aria-expanded={search}
            className="focus-ring"
            onClick={() => {
              setSearch(!search);
              setQuery("");
            }}
          >
            <Search />
          </button>
        ) : null}
      </div>
      {search ? (
        <div className="px-3 pb-2" ref={focusSearch}>
          <QuickFilter
            label="Filter servers"
            value={query}
            className="w-full"
            onChange={setQuery}
            onOpenFirst={() => {
              if (first && project) inspect({ project, sample: first }, false);
            }}
          />
        </div>
      ) : null}
      {project?.servers.length === 0 ? (
        <EmptyState icon="server" title="No servers yet">
          The {project.name} project is empty.
        </EmptyState>
      ) : count === 0 ? (
        <EmptyState
          icon="search"
          title={project ? "No matching servers" : "No matching projects"}
          action={
            <Button
              onClick={() => {
                setQuery("");
                setFilter(allStates);
                tools.current?.querySelector("button")?.focus();
              }}
            >
              Clear filters
            </Button>
          }
        />
      ) : (
        <ul data-phone-directory="" data-grid={grid}>
          {project
            ? servers?.map((sample) => (
                <UnitRow
                  key={sample.unit.id}
                  sample={sample}
                  open={(consoleOpen) => inspect({ project, sample }, consoleOpen)}
                />
              ))
            : visible.map((p) => <ProjectRow key={p.id} project={p} open={() => enter(p)} />)}
        </ul>
      )}
    </>
  );
}

// Short fixture history. It stays independent from the current status of each server.
const history = [
  {
    project: "observability",
    name: "grafana",
    action: "Halted after repeated exits",
    time: "1 min ago",
  },
  { project: "cloud", name: "cron", action: "Start requested", time: "3 min ago" },
  { project: "observability", name: "collector", action: "Process exited", time: "6 min ago" },
  { project: "mindustry", name: "testing-be", action: "Stopped by phinner", time: "18 min ago" },
  { project: "mindustry", name: "testing", action: "Stopped by phinner", time: "18 min ago" },
  { project: "mindustry", name: "survival", action: "Backup completed", time: "1 hr ago" },
  { project: "mail", name: "smtp", action: "Started by phinner", time: "2 hr ago" },
];

function RecentActivity({ project }: { readonly project: Project | undefined }) {
  const events = history.filter((event) => !project || event.project === project.name);
  return (
    <section className="px-4">
      <h2 className="py-4 font-heading">Activity</h2>
      {!events.length ? <EmptyState icon="inbox" title="No activity yet" /> : null}
      <ul className="divide-y">
        {events.map((event) => (
          <li
            key={event.project + event.name}
            className="flex items-center justify-between gap-2 py-3 text-sm"
          >
            <div className="min-w-0 wrap-anywhere">
              {!project ? <span className="text-muted-foreground">{event.project} / </span> : null}
              <strong className="font-semibold">{event.name}</strong>
              <span className="block text-xs text-muted-foreground">{event.action}</span>
            </div>
            <span className="shrink-0 text-xs text-muted-foreground">{event.time}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

const destinations = [
  { id: "list", label: "Fleet", icon: Layers },
  { id: "activity", label: "Activity", icon: Activity },
  { id: "access", label: "Access", icon: Users },
] as const;
type Page = (typeof destinations)[number]["id"];

function Dock({
  project,
  page,
  select,
  jump,
}: {
  readonly project: Project | undefined;
  readonly page: Page;
  readonly select: (page: Page) => void;
  readonly jump: () => void;
}) {
  return (
    <div data-phone-dock="">
      <nav aria-label={project?.name ?? "Workspace"} data-page={page}>
        {destinations.map(({ id, label, icon }) => {
          if (!project && id === "access") return null;
          const Glyph = project && id === "list" ? Box : icon;
          return (
            <button
              key={id}
              type="button"
              className="focus-ring-inset"
              aria-current={page === id ? "page" : undefined}
              onClick={() => select(id)}
            >
              <Glyph />
              {project && id === "list" ? "Servers" : label}
            </button>
          );
        })}
      </nav>
      {project ? null : (
        <button
          type="button"
          aria-label="Jump to server"
          aria-haspopup="dialog"
          className="focus-ring"
          onClick={jump}
        >
          <Search />
        </button>
      )}
    </div>
  );
}

function Jump({
  close,
  select,
}: {
  readonly close: () => void;
  readonly select: (target: Target) => void;
}) {
  const [query, setQuery] = useState("");
  const matches = fleet.filter(({ project, sample }) =>
    (project.name + " " + sample.unit.name).includes(query.trim().toLowerCase()),
  );
  const [first] = matches;
  return (
    <Dialog open title="Jump to server" onClose={close}>
      <div className="sticky -top-2 z-10 -mx-1 -mt-2 bg-popover px-1 py-2">
        <Input
          data-autofocus=""
          aria-label="Search all servers"
          className="h-11 text-base"
          placeholder="Project or server"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && first) {
              event.preventDefault();
              select(first);
            }
          }}
        />
      </div>
      {matches.length === 0 ? <EmptyState icon="search" title="No matching servers" /> : null}
      <ul className="divide-y">
        {matches.map((target) => (
          <li key={target.sample.unit.id}>
            <button
              type="button"
              className="flex w-full scroll-mt-16 items-center gap-2 py-2 text-left text-sm focus-ring-inset"
              onClick={() => select(target)}
            >
              <ServerTile unit={target.sample.unit} />
              <span className="min-w-0 flex-1 wrap-anywhere">
                {target.sample.unit.name}
                <small className="block text-muted-foreground">{target.project.name}</small>
              </span>
              <StatePill unit={target.sample.unit} className="px-2 py-0.5 text-2xs" />
            </button>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}

export function MobilePreview({
  project,
  onChange,
  menu,
}: {
  readonly project: Project | undefined;
  readonly onChange: (project: Project | undefined) => void;
  readonly menu: ReactNode;
}) {
  const [page, setPage] = useState<Page>("list");
  const [jump, setJump] = useState(false);
  const [detail, setDetail] = useState<(Target & { consoleOpen: boolean }) | null>(null);
  const items = fleet.filter((item) => !project || item.project === project);
  const select = (next: Page) => {
    setPage(next);
    window.scrollTo(0, 0);
  };
  const enter = (next: Project | undefined) => {
    onChange(next);
    window.scrollTo(0, 0);
  };
  return (
    <main data-phone-shell="">
      <Imprime projectId={project?.id}>
        <div data-phone-mast="">
          {project ? (
            <button
              type="button"
              data-phone-back=""
              className="focus-ring"
              aria-label="Back to Fleet"
              onClick={() => enter(undefined)}
            >
              <ChevronLeft />
            </button>
          ) : (
            <AllocoLogo open={false} />
          )}
          <div className="min-w-0 flex-1">
            <h1 className="mb-1 truncate font-heading tracking-heading">
              {project?.name ?? "xpdustry"}
            </h1>
            <Summary servers={items.map((item) => item.sample)} />
          </div>
          {menu}
        </div>
      </Imprime>
      <div hidden={page !== "list"}>
        <Directory
          project={project}
          enter={enter}
          inspect={(target, consoleOpen) => setDetail({ ...target, consoleOpen })}
        />
      </div>
      {page === "activity" ? <RecentActivity project={project} /> : null}
      {page === "access" ? (
        <section className="px-4">
          <h2 className="py-4 font-heading">Project access</h2>
          <p className="flex justify-between border-t py-4 text-sm">
            phinner <span className="text-muted-foreground">Owner</span>
          </p>
        </section>
      ) : null}
      <Dock project={project} page={page} select={select} jump={() => setJump(true)} />
      {jump ? (
        <Jump
          close={() => setJump(false)}
          select={(target) => {
            setJump(false);
            setDetail({ ...target, consoleOpen: false });
          }}
        />
      ) : null}
      {detail ? <Inspect {...detail} close={() => setDetail(null)} /> : null}
    </main>
  );
}
