/**
 * The HTTP requests the gateway answered on a server's domains, newest first, from its access log.
 * Each filter is the server's: a page holds only what matches, and scrolling reads older pages.
 */
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import {
  accessLogQuery,
  domainsQuery,
  NO_REQUEST_FILTER,
  refreshAccessLog,
  type RequestFilter,
} from "../api/network.ts";
import { statusTone } from "../node/LogLine.tsx";
import { Button } from "../ui/Button.tsx";
import { Pane, PaneBar } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { CopyAction } from "../ui/CopyValue.tsx";
import { DataSize } from "../ui/DataSize.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Select } from "../ui/Field.tsx";
import { GroupHead } from "../ui/Group.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { OlderPages, type Pages } from "../ui/OlderPages.tsx";
import { Pills } from "../ui/Pills.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { useSearch } from "../ui/search.ts";
import { Clock, dayHeading, Time, useNow } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";

type Unit = Schemas["Unit"];
type Request = Schemas["AccessLogRequest"];
type Domain = Schemas["Domain"];

const ALL = "all";

const STATUSES = [
  { value: ALL, label: "All" },
  { value: "2xx", label: "2xx" },
  { value: "3xx", label: "3xx" },
  { value: "4xx", label: "4xx" },
  { value: "5xx", label: "5xx" },
] as const;
type Status = (typeof STATUSES)[number]["value"];

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;

/** The domains a server answers on, its own and those whose paths route to it once seen. */
const hostChoices = (
  domains: ReadonlyArray<Domain>,
  seen: ReadonlyArray<Request>,
  picked: string,
) => {
  const own = domains.flatMap((domain) => (domain.kind === "http" ? [domain.hostname] : []));
  const hosts = new Set([...own, ...seen.map((request) => hostnameOf(request.host))]);
  if (picked !== "") hosts.add(picked);
  return [
    { value: ALL, label: "All domains" },
    ...[...hosts].toSorted().map((host) => ({ value: host, label: host })),
  ];
};

/** `Example.com:8443` reads `example.com`, as the server matches it. */
const hostnameOf = (host: string) => host.replace(/:\d+$/u, "").toLowerCase();

/** The line agents and the CLI read: `time method host+path status duration bytes client-ip`. */
const lineOf = (request: Request) =>
  [
    request.at,
    request.method,
    `${request.host}${request.uri}`,
    String(request.status),
    `${request.durationMs}ms`,
    `${request.bytes}B`,
    ...(request.clientIp === null ? [] : [request.clientIp]),
  ].join(" ");

const durationOf = (ms: number) =>
  ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;

function Status({ status }: { readonly status: number }) {
  if (status === 0) {
    return (
      <Tooltip content="The client left before an answer.">
        <span className="cursor-help text-muted-foreground">left</span>
      </Tooltip>
    );
  }
  return <span className={cn("font-semibold", statusTone(status))}>{status}</span>;
}

function Detail({ request }: { readonly request: Request }) {
  const fields: ReadonlyArray<readonly [string, string]> = [
    ["URL", `${request.host}${request.uri}`],
    ["Client", request.clientIp ?? "Not logged"],
    ["Took", `${request.durationMs.toLocaleString("en")} ms`],
    ["Body", `${request.bytes.toLocaleString("en")} bytes`],
  ];
  return (
    <div className="grid gap-2 border-t border-border/60 py-2 pr-2 pl-3 sm:pr-3 sm:pl-19">
      <div className="flex min-h-6 items-center gap-1">
        <p className="min-w-0 text-xs text-muted-foreground">
          Answered <Time at={request.at} exact />
        </p>
        <CopyAction text={lineOf(request)} what="line" />
      </div>
      <dl className="grid grid-cols-1 gap-y-1 font-mono text-xs">
        {fields.map(([key, value]) => (
          <div key={key} className="flex flex-col wrap-anywhere sm:flex-row sm:gap-4">
            <dt className="shrink-0 text-muted-foreground sm:w-16">{key}</dt>
            <dd className="min-w-0 wrap-anywhere text-foreground/85">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function RequestRow({
  request,
  showHost,
}: {
  readonly request: Request;
  readonly showHost: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Disclosure.Root
      open={open}
      onOpenChange={setOpen}
      className={cn("border-b border-b-border/50 last:border-b-0", open && "bg-muted/30")}
    >
      <Disclosure.Trigger className="flex w-full cursor-pointer items-baseline gap-2 py-1.5 pr-2.5 pl-3 text-left focus-ring-inset hover:bg-muted/50 focus-visible:bg-muted/50 sm:gap-3 sm:pr-3 pointer-coarse:min-h-11">
        <span className="w-13 shrink-0 font-mono text-2xs text-muted-foreground">
          <Clock at={request.at} precision="seconds" />
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs">
          <span className="mr-1.5 font-semibold text-foreground/85">{request.method}</span>
          {showHost ? <span className="text-muted-foreground">{request.host}</span> : null}
          <span className="text-foreground">{request.uri}</span>
        </span>
        <span className="flex shrink-0 gap-2 font-mono text-2xs whitespace-nowrap text-muted-foreground tabular-nums">
          <Status status={request.status} />
          <span className="w-12 text-right">{durationOf(request.durationMs)}</span>
          <DataSize bytes={request.bytes} className="w-14 text-right max-sm:hidden" />
        </span>
      </Disclosure.Trigger>
      <Disclosure.Panel>
        <Detail request={request} />
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}

interface Day {
  readonly key: string;
  readonly heading: ReturnType<typeof dayHeading>;
  readonly requests: Array<{ readonly request: Request; readonly key: string }>;
}

/** Requests under a heading for each day before today, as the node's log reads. */
const daysOf = (requests: ReadonlyArray<Request>, now: number): ReadonlyArray<Day> => {
  const days: Array<Day> = [];
  requests.forEach((request, index) => {
    const day = dayHeading(request.at, now);
    const key = day?.key ?? "undated";
    const row = { request, key: `${index}:${request.at}` };
    const last = days.at(-1);
    if (last?.key === key) last.requests.push(row);
    else {
      days.push({
        key,
        heading: days.length > 0 || day?.isToday === false ? day : null,
        requests: [row],
      });
    }
  });
  return days;
};

function Rows({
  requests,
  showHost,
  stale,
  pages,
}: {
  readonly requests: ReadonlyArray<Request>;
  readonly showHost: boolean;
  readonly stale: boolean;
  readonly pages: Pages;
}) {
  const now = useNow();
  return (
    <div className={cn(stale && "opacity-60 transition-opacity")}>
      <div role="list" aria-label="Requests, newest first">
        {daysOf(requests, now).map((day) => (
          <div key={day.key} className="relative">
            {day.heading === null ? null : (
              <div className="sticky top-screen z-5 flex h-7.5 items-center gap-2 border-b bg-secondary/90 px-3 text-2xs backdrop-blur-xs">
                <Icon name="calendar" className="size-3.5 text-muted-foreground" />
                <span className="font-semibold text-foreground">{day.heading.label}</span>
                <span className="text-muted-foreground">{day.heading.date}</span>
              </div>
            )}
            {day.requests.map(({ request, key }) => (
              <div role="listitem" key={key}>
                <RequestRow request={request} showHost={showHost} />
              </div>
            ))}
          </div>
        ))}
      </div>
      <OlderPages
        pages={pages}
        noun="requests"
        end="Nothing older is kept: the gateway keeps a week at most."
      />
    </div>
  );
}

const isFiltered = (filter: RequestFilter) =>
  filter.host !== "" || filter.status !== "" || filter.method !== "" || filter.path !== "";

function NoRequests({
  filtered,
  pages,
  onClear,
}: {
  readonly filtered: boolean;
  readonly pages: Pages;
  readonly onClear: () => void;
}) {
  // A read scans so much of the log: an empty page may still have older ones to read.
  if (pages.hasNextPage || pages.isFetchingNextPage) {
    return (
      <EmptyState
        icon="search"
        title="Looking further back…"
        className="m-4"
        action={<OlderPages pages={pages} noun="requests" end="" />}
      />
    );
  }
  return (
    <EmptyState
      icon="globe"
      title={filtered ? "No requests match" : "No requests yet"}
      className="m-4"
      action={
        filtered ? (
          <Button size="sm" variant="outline" onClick={onClear}>
            Show every request
          </Button>
        ) : undefined
      }
    >
      {filtered
        ? null
        : "Requests show here once the gateway answers one on this server's domains."}
    </EmptyState>
  );
}

function Filters({
  filter,
  hosts,
  onChange,
}: {
  readonly filter: RequestFilter;
  readonly hosts: ReturnType<typeof hostChoices>;
  readonly onChange: (filter: RequestFilter) => void;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 phone:order-last phone:basis-full desk:contents">
      <Select
        aria-label="Domain"
        className="h-8 min-w-0 phone:flex-1 desk:max-w-56"
        value={filter.host === "" ? ALL : filter.host}
        options={hosts}
        onValueChange={(host) => onChange({ ...filter, host: host === ALL ? "" : host })}
      />
      <div className="phone:order-last phone:basis-full">
        <Pills<Status>
          label="Status"
          value={STATUSES.find((each) => each.value === filter.status)?.value ?? ALL}
          choices={STATUSES}
          onChange={(status) => onChange({ ...filter, status: status === ALL ? "" : status })}
        />
      </div>
      <Select
        aria-label="Method"
        className="h-8 w-34"
        value={filter.method === "" ? ALL : filter.method}
        options={[
          { value: ALL, label: "Any method" },
          ...METHODS.map((method) => ({ value: method, label: method })),
        ]}
        onValueChange={(method) => onChange({ ...filter, method: method === ALL ? "" : method })}
      />
    </div>
  );
}

function RequestLog({
  unit,
  domains,
}: {
  readonly unit: Unit;
  readonly domains: ReadonlyArray<Domain>;
}) {
  const client = useQueryClient();
  const search = useSearch();
  const [picked, setPicked] = useState<Omit<RequestFilter, "path">>(NO_REQUEST_FILTER);
  const filter: RequestFilter = { ...picked, path: search.search };
  const logs = useInfiniteQuery(accessLogQuery(unit.id, filter));
  const requests = logs.data?.pages.flatMap((page) => page.requests) ?? [];
  const hosts = hostChoices(domains, requests, filter.host);
  const refreshing = logs.isFetching && !logs.isFetchingNextPage;
  return (
    <Pane>
      <PaneBar className="min-w-0 flex-wrap gap-y-2">
        <form
          role="search"
          className="min-w-40 flex-1 desk:max-w-64"
          onSubmit={(event) => {
            event.preventDefault();
            search.run();
          }}
        >
          <QuickFilter
            label="Filter by path"
            placeholder="Path or query…"
            value={search.draft}
            onChange={search.type}
          />
        </form>
        <Filters
          filter={filter}
          hosts={hosts}
          onChange={({ host, status, method }) => setPicked({ host, status, method })}
        />
        <Tooltip content="Refresh" className="ml-auto">
          <Button
            size="toolbar-icon"
            variant="ghost"
            aria-label="Refresh"
            aria-busy={refreshing}
            onClick={() => void refreshAccessLog(client, unit.id, filter)}
          >
            <Icon
              name="refresh"
              className={cn(refreshing && "animate-spin motion-reduce:animate-none")}
            />
          </Button>
        </Tooltip>
      </PaneBar>
      <Loaded query={logs} className="m-4">
        {() =>
          requests.length === 0 ? (
            <NoRequests
              filtered={isFiltered(filter)}
              pages={logs}
              onClear={() => {
                search.clear();
                setPicked(NO_REQUEST_FILTER);
              }}
            />
          ) : (
            <Rows
              requests={requests}
              showHost={filter.host === "" && hosts.length > 2}
              stale={logs.isPlaceholderData}
              pages={logs}
            />
          )
        }
      </Loaded>
    </Pane>
  );
}

/** Shown to whoever reads the console, on a server a domain answers for. */
export function Requests({ unit }: { readonly unit: Unit }) {
  const gate = useCapability({ action: "console.read", targets: { unit: unit.id } });
  const domains = useQuery(domainsQuery(unit.id)).data;
  const routed =
    domains !== undefined &&
    (domains.domains.some((domain) => domain.kind === "http") ||
      (domains.routedPortIds?.length ?? 0) > 0);
  const id = useId();
  if (!gate.allowed || !routed) return null;
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-3">
      <GroupHead
        heading={{ id }}
        icon="pulse"
        title="Requests"
        description="What the gateway answered on this server's domains, newest first. It keeps a week at most."
      />
      <RequestLog unit={unit} domains={domains.domains} />
    </section>
  );
}
