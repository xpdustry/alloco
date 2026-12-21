import { HistoryVerbs } from "@alloco/contract/pure";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, History, ListFilter, Workflow } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import type { Schemas } from "../api/client.ts";
import { historyQuery } from "../api/operations.ts";
import { Card, HeaderBar } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Checkbox, Select } from "../ui/Field.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { LoadMore } from "../ui/LoadMore.tsx";
import type { Option, Options } from "../ui/options.ts";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Feed, type UnitNames } from "./Feed.tsx";
import { collapse, summarize } from "./timeline.ts";

type ExtraLabel = "Runs" | "Operations";

interface HistoryProps {
  readonly scope: string;
  readonly units: UnitNames;
  readonly projects?: ReadonlyArray<Pick<Schemas["Project"], "id" | "name">>;
  readonly here?: string;
  readonly extra?: {
    readonly label: ExtraLabel;
    readonly content: ReactNode;
    readonly notice?: ReactNode;
  };
}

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
  readonly group: boolean;
}
const initial: Filters = { project: "", server: "", category: "", group: true };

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
          className="touch-target max-md:h-10"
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
          className="touch-target max-md:h-10"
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
        className="touch-target max-md:h-10"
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
  clear,
}: HistoryProps & {
  readonly filters: Filters;
  readonly search: string;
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
          const rows = filters.group ? summarize(entries) : entries;
          // When the oldest entry loaded was filed, while the next page may add to a group.
          const edge = history.hasNextPage ? (entries.at(-1)?.at ?? null) : null;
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
            <div className="p-3 max-md:px-4 @sm:p-4">
              <Feed
                // A search shows its hits, none of them inside a closed group.
                entries={filters.group && search === "" ? collapse(rows, edge) : rows}
                units={units}
                expand
                search={search}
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

function FilterButton({
  count,
  extra,
}: {
  readonly count: number;
  readonly extra: ExtraLabel | undefined;
}) {
  return (
    <Disclosure.Trigger
      render={
        <Button
          variant="outline"
          aria-label={count === 0 ? "Filters" : `Filters (${count})`}
          className="touch-target max-md:h-10"
        />
      }
    >
      <ListFilter aria-hidden />
      <span className={extra === undefined ? undefined : "@max-md:sr-only"}>Filters</span>
      {count === 0 ? null : (
        <span className="text-xs text-muted-foreground tabular-nums">{count}</span>
      )}
    </Disclosure.Trigger>
  );
}

function ActivityToolbar({
  source,
  filters,
  setFilters,
  search,
  showExtra,
  onExtra,
}: {
  readonly source: HistoryProps;
  readonly filters: Filters;
  readonly setFilters: (next: Filters) => void;
  readonly search: ReturnType<typeof useActivitySearch>;
  readonly showExtra: boolean;
  readonly onExtra: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { extra, scope } = source;
  const count = [filters.project, filters.server, filters.category, !filters.group].filter(
    Boolean,
  ).length;
  return (
    <Disclosure.Root open={open} onOpenChange={setOpen} className="contents">
      <HeaderBar className="@sm:px-4">
        {showExtra ? null : (
          <>
            <QuickFilter
              label="Search activity"
              placeholder={source.projects === undefined ? "Search" : "Search activity"}
              className="flex-1"
              value={search.input}
              onChange={search.changeSearch}
            />
            {scope === "node" ? (
              <div className="w-30 @sm:w-40">
                <Selectors {...source} filters={filters} onChange={setFilters} />
              </div>
            ) : (
              <FilterButton count={count} extra={extra?.label} />
            )}
          </>
        )}
        {extra === undefined ? null : (
          <ExtraButton label={extra.label} active={showExtra} onClick={onExtra} />
        )}
      </HeaderBar>
      {scope === "node" || showExtra ? null : (
        <Disclosure.Panel>
          <div className="flex flex-col gap-2 border-b p-3 max-md:px-4 max-md:py-2 @sm:px-4 @2xl:flex-row @2xl:items-center @2xl:gap-4">
            <div
              className={cn(
                "grid min-w-0 grid-cols-1 gap-2 @sm:auto-cols-fr @sm:grid-flow-col @sm:grid-cols-none @2xl:flex-1",
                source.here !== undefined && "@2xl:max-w-52",
              )}
            >
              <Selectors {...source} filters={filters} onChange={setFilters} />
            </div>
            <div className="flex min-h-8 items-center justify-between gap-2">
              <Checkbox
                label="Group related events"
                checked={filters.group}
                className="py-1.5 max-md:py-3"
                onCheckedChange={(group) => setFilters({ ...filters, group })}
              />
              <Button
                variant="ghost"
                size="sm"
                aria-label="Reset filters"
                className="max-md:h-10"
                disabled={count === 0}
                onClick={() => setFilters(initial)}
              >
                Reset
              </Button>
            </div>
          </div>
        </Disclosure.Panel>
      )}
    </Disclosure.Root>
  );
}

function ExtraButton({
  label,
  active,
  onClick,
}: {
  readonly label: ExtraLabel;
  readonly active: boolean;
  readonly onClick: () => void;
}) {
  const Glyph = label === "Runs" ? History : Workflow;
  return (
    <>
      <Button
        variant="outline"
        aria-label={active ? "Back to activity" : label}
        className="touch-target max-md:h-10"
        onClick={onClick}
      >
        {active ? (
          <>
            <ArrowLeft aria-hidden />
            Activity
          </>
        ) : (
          <>
            <Glyph aria-hidden />
            <span className="@max-sm:hidden">{label}</span>
            <span className="@sm:hidden">{label === "Runs" ? "Runs" : "Ops"}</span>
          </>
        )}
      </Button>
      {active ? <h2 className="ml-1 text-sm font-medium">{label}</h2> : null}
    </>
  );
}

function Activity(props: HistoryProps) {
  const { extra } = props;
  const [showExtra, setShowExtra] = useState(false);
  const [filters, setFilters] = useState(initial);
  const query = useActivitySearch();
  const clear = () => {
    setFilters(initial);
    query.changeSearch("");
  };
  return (
    <Card className="@container">
      <ActivityToolbar
        source={props}
        filters={filters}
        setFilters={setFilters}
        search={query}
        showExtra={showExtra}
        onExtra={() => setShowExtra(!showExtra)}
      />
      {showExtra ? (
        extra?.content
      ) : (
        <>
          {extra?.notice === undefined ? null : (
            <button
              type="button"
              className="flex items-center gap-2 border-b px-4 py-2 text-left text-xs focus-ring hover:bg-accent/40 max-md:min-h-11"
              onClick={() => setShowExtra(true)}
            >
              {extra.notice}
              <ChevronRight aria-hidden className="ml-auto size-4 text-muted-foreground" />
            </button>
          )}
          <div
            aria-busy={query.pending}
            className={cn(query.pending && "pointer-events-none opacity-50")}
          >
            <Events {...props} filters={filters} search={query.search} clear={clear} />
          </div>
        </>
      )}
    </Card>
  );
}

export function HistoryList(props: HistoryProps) {
  return <Activity key={props.scope} {...props} />;
}
