import { HistoryVerbs } from "@alloco/contract/pure";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ChevronRight, ListFilter, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import type { Schemas } from "../api/client.ts";
import { historyQuery } from "../api/operations.ts";
import { Card } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Select } from "../ui/Field.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { LoadMore } from "../ui/LoadMore.tsx";
import type { Option, Options } from "../ui/options.ts";
import { Pills } from "../ui/Pills.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Feed, type UnitNames } from "./Feed.tsx";
import { summarize } from "./timeline.ts";

interface HistoryProps {
  readonly scope: string;
  readonly units: UnitNames;
  readonly projects?: ReadonlyArray<Pick<Schemas["Project"], "id" | "name">>;
  readonly here?: string;
  readonly extra?: {
    readonly label: "Runs" | "Operations";
    readonly content: ReactNode;
    readonly notice?: ReactNode;
  };
}

type View = "summary" | "all" | "extra";
const views = [
  { value: "summary", label: "Summary" },
  { value: "all", label: "All events" },
] as const;

const labels: Readonly<Record<HistoryVerbs.Category, string>> = {
  servers: "Server lifecycle",
  failures: "Problems",
  commands: "Commands",
  projects: "Projects",
  domains: "Domains",
  access: "Access",
  storage: "Storage",
  system: "System",
};

const categoriesFor = (scope: string): ReadonlyArray<HistoryVerbs.Category> => {
  if (scope === "node") return ["access", "domains", "storage", "system"];
  if (scope.startsWith("unit:"))
    return ["servers", "failures", "commands", "domains", "access", "system"];
  return ["servers", "failures", "commands", "projects", "domains", "access", "storage", "system"];
};

const serverOptions = (units: UnitNames, project: string): Options => {
  const options: Array<Option> = [{ value: "", label: "All servers" }];
  const groups = new Map<string, Array<Option>>();
  for (const [value, unit] of units) {
    if (project !== "" && unit.project?.id !== project) continue;
    const option = { value, label: unit.name };
    if (project !== "" || unit.project === undefined) options.push(option);
    else {
      const group = groups.get(unit.project.name) ?? [];
      group.push(option);
      groups.set(unit.project.name, group);
    }
  }
  return [...options, ...Array.from(groups, ([group, choices]) => ({ group, options: choices }))];
};

interface Filters {
  readonly project: string;
  readonly server: string;
  readonly category: string;
}
const initial: Filters = { project: "", server: "", category: "" };

function Selectors({
  scope,
  units,
  projects,
  filters,
  onChange,
}: HistoryProps & {
  readonly filters: Filters;
  readonly onChange: (filters: Filters) => void;
}) {
  const { project, server, category } = filters;
  return (
    <>
      {projects === undefined ? null : (
        <Select
          aria-label="Project"
          options={[
            { value: "", label: "All projects" },
            ...projects.map(({ id, name }) => ({ value: id, label: name })),
          ]}
          value={project}
          placeholder="Unknown project"
          onValueChange={(value) => onChange({ ...filters, project: value, server: "" })}
        />
      )}
      {projects !== undefined || scope.startsWith("project:") ? (
        <Select
          aria-label="Server"
          options={serverOptions(units, project)}
          value={server}
          placeholder="Unknown server"
          onValueChange={(value) => {
            const next = { ...filters, server: value };
            const supported = categoriesFor(targetOf(scope, next)).some((key) => key === category);
            onChange(supported ? next : { ...next, category: "" });
          }}
        />
      ) : null}
      <Select
        aria-label="Event type"
        options={[
          { value: "", label: "All types" },
          ...categoriesFor(targetOf(scope, filters)).map((value) => ({
            value,
            label: labels[value],
          })),
        ]}
        value={category}
        onValueChange={(value) => onChange({ ...filters, category: value })}
      />
    </>
  );
}

const targetOf = (scope: string, { server, project }: Filters) => {
  if (server !== "") return `unit:${server}`;
  if (project !== "") return `project:${project}`;
  return scope;
};

function Events({
  scope,
  units,
  here,
  filters,
  search,
  summary,
  clear,
}: HistoryProps & {
  readonly filters: Filters;
  readonly search: string;
  readonly summary: boolean;
  readonly clear: () => void;
}) {
  const target = targetOf(scope, filters);
  const category = HistoryVerbs.categories.find((value) => value === filters.category);
  const filtered = target !== scope || category !== undefined || search !== "";
  const history = useInfiniteQuery(
    historyQuery(target, {
      ...(category === undefined ? {} : { category }),
      ...(search === "" ? {} : { search }),
    }),
  );
  return (
    <>
      <Loaded query={history} className="m-3">
        {(data) => {
          const entries = data.pages.flatMap((page) => page.entries);
          if (entries.length === 0)
            return filtered ? (
              <EmptyState
                icon="history"
                title="No matching activity"
                action={
                  <Button variant="outline" size="sm" onClick={clear}>
                    Clear filters
                  </Button>
                }
              />
            ) : (
              <EmptyState icon="history" title="No activity yet" />
            );
          return (
            <div className="p-3 @sm:p-4">
              <Feed
                entries={summary ? summarize(entries) : entries}
                units={units}
                expand
                {...(here === undefined ? {} : { here })}
              />
            </div>
          );
        }}
      </Loaded>
      <LoadMore query={history} />
    </>
  );
}

const useActivitySearch = () => {
  const [input, setInput] = useState("");
  const [search, setSearch] = useState("");
  const query = input.trim();
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- debounce the server request while the input stays responsive.
  useEffect(() => {
    if (query === search) return;
    const timer = setTimeout(() => setSearch(query), 200);
    return () => clearTimeout(timer);
  }, [query, search]);
  const changeSearch = (text: string) => {
    setInput(text.slice(0, HistoryVerbs.SEARCH_LIMIT));
    if (text.trim() === "") setSearch("");
  };
  return { input, search, pending: query !== search, changeSearch };
};

type Layout = "node" | "org" | "project" | "server";

const layoutOf = ({ scope, projects, here }: HistoryProps): Layout => {
  if (scope === "node") return "node";
  if (projects !== undefined) return "org";
  return here === undefined ? "project" : "server";
};

function FilterToggle({
  org,
  count,
  open,
  onToggle,
}: {
  readonly org: boolean;
  readonly count: number;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  return (
    <Button
      size="sm"
      variant="outline"
      className={cn(
        "ml-auto h-8 gap-1.5",
        org ? "@4xl:hidden" : "@3xl:hidden",
        !org && "@max-xl:order-2 @max-xl:shrink-0",
      )}
      aria-label={count === 0 ? "Filters" : `Filters (${count})`}
      aria-expanded={open}
      onClick={onToggle}
    >
      <ListFilter aria-hidden />
      <span className={cn(!org && "@max-sm:sr-only")}>Filters</span>
      {count === 0 ? null : <span className="text-muted-foreground">{count}</span>}
    </Button>
  );
}

function EventFilters({
  source,
  filters,
  setFilters,
  input,
  changeSearch,
}: {
  readonly source: HistoryProps;
  readonly filters: Filters;
  readonly setFilters: (next: Filters) => void;
  readonly input: string;
  readonly changeSearch: (next: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const layout = layoutOf(source);
  const org = layout === "org";
  const single = layout === "server" || layout === "node";
  const count = Object.values(filters).filter((value) => value !== "").length;
  return (
    <>
      <QuickFilter
        label="Search activity"
        placeholder={single ? "Search" : "Search activity"}
        className={cn(
          "min-w-0 flex-1",
          org && "@max-xl:order-2 @max-xl:basis-full",
          layout === "project" && "@max-xl:order-2",
        )}
        value={input}
        onChange={changeSearch}
      />
      {single ? null : (
        <FilterToggle org={org} count={count} open={open} onToggle={() => setOpen(!open)} />
      )}
      <div
        className={cn(
          "flex min-w-0 items-center gap-2",
          single ? "w-30 @sm:w-40" : "order-3 w-full",
          !single && !open && "hidden",
          org && "@4xl:flex @4xl:w-116",
          layout === "project" && "@3xl:flex @3xl:w-80",
        )}
      >
        <div
          className={cn(
            "grid min-w-0 flex-1 gap-2 @sm:auto-cols-fr @sm:grid-flow-col",
            !single && "@max-sm:grid-cols-1",
          )}
        >
          <Selectors {...source} filters={filters} onChange={setFilters} />
        </div>
        {single || count === 0 ? null : (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Reset filters"
            onClick={() => setFilters(initial)}
          >
            <X />
          </Button>
        )}
      </div>
    </>
  );
}

function Activity(props: HistoryProps) {
  const { extra } = props;
  const [view, setView] = useState<View>("summary");
  const [filters, setFilters] = useState(initial);
  const layout = layoutOf(props);
  const { input, search, pending, changeSearch } = useActivitySearch();
  const clear = () => {
    setFilters(initial);
    changeSearch("");
  };
  return (
    <Card className="@container">
      <div className="flex flex-wrap items-center gap-2 border-b p-3 @sm:px-4">
        {layout === "node" ? null : (
          <div
            className={cn(
              "flex",
              layout === "server" && "@max-2xl:basis-full",
              layout === "project" && "@max-xl:basis-full",
            )}
          >
            <Pills<View>
              label="Activity view"
              value={view}
              choices={
                extra === undefined ? views : [...views, { value: "extra", label: extra.label }]
              }
              onChange={setView}
            />
          </div>
        )}
        {view === "extra" ? null : (
          <EventFilters
            source={props}
            filters={filters}
            setFilters={setFilters}
            input={input}
            changeSearch={changeSearch}
          />
        )}
      </div>
      {view === "extra" ? (
        extra?.content
      ) : (
        <>
          {extra?.notice === undefined ? null : (
            <button
              type="button"
              className="flex items-center gap-2 border-b px-4 py-2 text-left text-xs focus-ring hover:bg-accent/40"
              onClick={() => setView("extra")}
            >
              {extra.notice}
              <ChevronRight aria-hidden className="ml-auto size-4 text-muted-foreground" />
            </button>
          )}
          <div aria-busy={pending} className={cn(pending && "pointer-events-none opacity-50")}>
            <Events
              {...props}
              filters={filters}
              search={search}
              summary={view === "summary"}
              clear={clear}
            />
          </div>
        </>
      )}
    </Card>
  );
}

export function HistoryList(props: HistoryProps) {
  return <Activity key={props.scope} {...props} />;
}
