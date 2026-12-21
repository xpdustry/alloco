import { HistoryVerbs } from "@alloco/contract/pure";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, History, ListFilter, Workflow } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import type { Schemas } from "../api/client.ts";
import { historyQuery } from "../api/operations.ts";
import { Card } from "../ui/Card.tsx";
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
import { useActivityPeople } from "./people.ts";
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
  readonly person: string;
  readonly group: boolean;
}
const initial: Filters = { project: "", server: "", category: "", person: "", group: true };

type People = ReturnType<typeof useActivityPeople>;

function Selectors({
  scope,
  units,
  projects,
  people,
  filters,
  onChange,
}: HistoryProps & {
  readonly people: People;
  readonly filters: Filters;
  readonly onChange: (filters: Filters) => void;
}) {
  const { project, server, category, person } = filters;
  return (
    <>
      {projects === undefined ? null : (
        <Select
          aria-label="Project"
          className="touch-target"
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
          className="touch-target"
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
        className="touch-target"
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
      {people === undefined ? null : (
        <Select
          aria-label="Person"
          className="touch-target"
          options={[{ value: "", label: "Everyone" }, ...people]}
          value={person}
          placeholder="Unknown person"
          onValueChange={(value) => onChange({ ...filters, person: value })}
        />
      )}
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
  const { person } = filters;
  const filtered = target !== scope || category !== undefined || person !== "" || search !== "";
  const history = useInfiniteQuery(
    historyQuery(target, {
      ...(category === undefined ? {} : { category }),
      ...(search === "" ? {} : { search }),
      ...(person === "" ? {} : { person }),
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
            <div className="p-3 @sm:p-4 phone:px-4">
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
          className="touch-target"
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
  people,
  filters,
  setFilters,
  search,
  showExtra,
  onExtra,
}: {
  readonly source: HistoryProps;
  readonly people: People;
  readonly filters: Filters;
  readonly setFilters: (next: Filters) => void;
  readonly search: ReturnType<typeof useActivitySearch>;
  readonly showExtra: boolean;
  readonly onExtra: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { extra } = source;
  const count = [
    filters.project,
    filters.server,
    filters.category,
    filters.person,
    !filters.group,
  ].filter(Boolean).length;
  return (
    <Disclosure.Root
      open={open}
      onOpenChange={setOpen}
      data-slot="group-head"
      className="@container flex flex-col"
    >
      <div data-slot="group-toolbar" className="flex min-w-0 items-center gap-2">
        {showExtra ? null : (
          <>
            <QuickFilter
              label="Search activity"
              placeholder={source.projects === undefined ? "Search" : "Search activity"}
              className="max-w-sm flex-1"
              value={search.input}
              onChange={search.changeSearch}
            />
            <FilterButton count={count} extra={extra?.label} />
          </>
        )}
        {extra === undefined ? null : (
          <ExtraButton label={extra.label} active={showExtra} onClick={onExtra} />
        )}
      </div>
      {showExtra ? null : (
        <Disclosure.Panel>
          <div className="flex flex-col gap-2 pt-2 @4xl:flex-row @4xl:items-center @4xl:gap-4">
            <div
              className={cn(
                "grid min-w-0 grid-cols-2 gap-2 *:only:col-span-2 @2xl:auto-cols-fr @2xl:grid-flow-col @2xl:grid-cols-none @2xl:*:only:col-span-1 @4xl:flex-1",
                // A server or the node has no places to pick among: two selects at most.
                (source.here !== undefined || source.scope === "node") &&
                  (people === undefined ? "@4xl:max-w-52" : "@4xl:max-w-104"),
              )}
            >
              <Selectors {...source} people={people} filters={filters} onChange={setFilters} />
            </div>
            <div className="flex min-h-8 items-center justify-between gap-2">
              <Checkbox
                label="Group related events"
                checked={filters.group}
                className="py-1.5 phone:py-3"
                onCheckedChange={(group) => setFilters({ ...filters, group })}
              />
              <Button
                variant="ghost"
                size="sm"
                aria-label="Reset filters"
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
        className="touch-target"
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
      {active ? (
        <h2 className="ml-1 text-base leading-6 font-heading font-semibold">{label}</h2>
      ) : null}
    </>
  );
}

function Activity(props: HistoryProps) {
  const { extra } = props;
  const [showExtra, setShowExtra] = useState(false);
  const [chosen, setFilters] = useState(initial);
  const people = useActivityPeople(props.scope);
  // A right lost meanwhile takes the select away, so its choice must not go on narrowing the feed.
  const filters = people === undefined ? { ...chosen, person: "" } : chosen;
  const query = useActivitySearch();
  const clear = () => {
    setFilters(initial);
    query.changeSearch("");
  };
  return (
    <section data-slot="group" aria-label="Activity" className="flex min-w-0 flex-col gap-3">
      <ActivityToolbar
        source={props}
        people={people}
        filters={filters}
        setFilters={setFilters}
        search={query}
        showExtra={showExtra}
        onExtra={() => setShowExtra(!showExtra)}
      />
      <Card className="@container">
        {showExtra ? (
          extra?.content
        ) : (
          <>
            {extra?.notice === undefined ? null : (
              <button
                type="button"
                className="touch-target flex items-center gap-2 border-b px-4 py-2 text-left text-xs focus-ring hover:bg-accent/40 pointer-coarse:min-h-11"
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
    </section>
  );
}

export function HistoryList(props: HistoryProps) {
  return <Activity key={props.scope} {...props} />;
}
