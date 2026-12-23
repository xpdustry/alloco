import { DomainRouting } from "@alloco/contract/pure";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { portsQuery, unitsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { REMOVE_MARK, useRowFocus } from "../projects/rowFocus.ts";
import { Button } from "../ui/Button.tsx";
import { Callout } from "../ui/Callout.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { Field, Input, Select } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Pills } from "../ui/Pills.tsx";
import { RemoveButton } from "../ui/RemoveButton.tsx";
import { CheckOption } from "./DnsFields.tsx";
import { type RouteDraft, type RoutingDraft, STATUSES, statusOf } from "./routing.ts";

type Unit = Schemas["Unit"];
type HttpDomain = Schemas["HttpDomain"];
type Target = { readonly value: string; readonly label: string };

const MODES = [
  { value: "proxy", label: "Proxy to this server" },
  { value: "redirect", label: "Redirect" },
] as const;

/** Marks a row's Path input, which takes focus when its row is added. */
const PATH_MARK = { "data-route-path": "" } as const;

/**
 * HTTP ports of the project's servers a path may go to, besides the domain's own port (which
 * already answers every other path), plus those the domain routes to that are no longer listed.
 */
export const useRouteTargets = (unit: Unit, domain: HttpDomain, scope: "project" | "linked") => {
  const units = useQuery(unitsQuery(unit.projectId));
  // oxlint-disable-next-line alloco/no-empty-query-fallback -- until the project's servers load, only the routes the domain holds are offered; `failed` says when they cannot.
  const all = units.data?.units ?? [];
  const listed =
    scope === "project"
      ? all
      : all.filter((each) => domain.routes.some((route) => route.unitId === each.id));
  const ports = useQueries({
    queries: listed.map((each) => ({ ...portsQuery(each.id), retry: false })),
    combine: (results) => ({
      pending: results.some((result) => result.isPending),
      failed: results.some((result) => result.isError),
      targets: results.flatMap((result, index) =>
        // oxlint-disable-next-line alloco/no-empty-query-fallback -- a server whose ports cannot be read offers none; `failed` says so.
        (result.data?.ports ?? [])
          .filter((port) => port.http && port.protocol === "tcp" && port.id !== domain.portId)
          .map((port) => ({
            value: port.id,
            label: `${listed[index]?.name ?? port.unitId}:${port.containerPort}`,
          })),
      ),
    }),
  });
  const elsewhere = domain.routes
    .filter((route) => !ports.targets.some((port) => port.value === route.portId))
    .map((route) => ({ value: route.portId, label: `${route.portId} (${route.unitId})` }));
  return {
    loading: units.isPending || ports.pending,
    failed: units.isError || ports.failed,
    targets: [...ports.targets, ...elsewhere],
  };
};

const targetPlaceholder = (
  targets: ReadonlyArray<Target>,
  read: { readonly loading: boolean; readonly failed: boolean },
) => {
  if (targets.length > 0) return "Pick an HTTP port";
  if (read.loading) return "Loading ports…";
  return read.failed ? "Ports could not be loaded" : "No other HTTP ports";
};

function RouteRow({
  index,
  route,
  targets,
  read,
  error,
  onChange,
  onRemove,
}: {
  readonly index: number;
  readonly route: RouteDraft;
  readonly targets: ReadonlyArray<Target>;
  readonly read: { readonly loading: boolean; readonly failed: boolean };
  readonly error: { readonly field: "path" | "portId"; readonly detail: string } | null;
  readonly onChange: (route: RouteDraft) => void;
  readonly onRemove: () => void;
}) {
  const headingId = useId();
  const prefix = stripExample(route.path);
  return (
    <li
      role="group"
      aria-labelledby={headingId}
      className="relative grid gap-2 rounded-lg border border-border/70 p-3"
    >
      <span id={headingId} className="flex h-7 items-center text-xs font-medium">
        Route {index + 1}
      </span>
      <div className="grid gap-2 sm:grid-cols-2">
        <Field label="Path" error={error?.field === "path" ? error.detail : null}>
          {(id, describedBy) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              aria-invalid={error?.field === "path" || undefined}
              className="font-mono"
              placeholder="/api/*"
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="off"
              value={route.path}
              onChange={(event) => onChange({ ...route, path: event.target.value })}
              {...PATH_MARK}
            />
          )}
        </Field>
        <Field label="Goes to" error={error?.field === "portId" ? error.detail : null}>
          {(id, describedBy) => (
            <Select
              id={id}
              aria-describedby={describedBy}
              aria-invalid={error?.field === "portId" || undefined}
              placeholder={targetPlaceholder(targets, read)}
              disabled={targets.length === 0}
              options={targets}
              value={route.portId}
              onValueChange={(portId) => onChange({ ...route, portId })}
            />
          )}
        </Field>
      </div>
      <CheckOption
        label="Strip the prefix"
        checked={route.stripPrefix}
        onChange={(stripPrefix) => onChange({ ...route, stripPrefix })}
      >
        Forwards <code>{prefix}/example</code> as <code>/example</code> to the target port.
      </CheckOption>
      {/* Last in DOM order so Tab reaches the row's fields first; drawn in the header corner. */}
      <RemoveButton
        className="absolute top-3 right-3"
        label={`Remove route ${index + 1}`}
        {...REMOVE_MARK}
        onClick={onRemove}
      />
    </li>
  );
}

const stripExample = (path: string) =>
  DomainRouting.pathProblem(path) === undefined ? DomainRouting.prefixOf(path) : "/api";

/** Where `pointer` names a field of route `index`, that field and why. */
const routeError = (index: number, problem: { pointer: string; detail: string } | null) => {
  const match = problem?.pointer.match(/^\/routes\/(\d+)\/(path|portId)$/u);
  if (
    problem === null ||
    problem.detail === "" ||
    match === null ||
    match === undefined ||
    Number(match[1]) !== index
  ) {
    return null;
  }
  return {
    field: match[2] === "path" ? ("path" as const) : ("portId" as const),
    detail: problem.detail,
  };
};

/** What the disclosure holds, for its trigger while closed. */
const routingSummary = (draft: RoutingDraft) => {
  if (draft.mode === "redirect") return `Redirect (${draft.status})`;
  const count = draft.routes.length;
  if (count === 0) return "Default (this server)";
  return `${count} path ${count === 1 ? "route" : "routes"}`;
};

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

function PathRoutes({
  unit,
  domain,
  draft,
  problem,
  onChange,
}: {
  readonly unit: Unit;
  readonly domain: HttpDomain;
  readonly draft: RoutingDraft;
  readonly problem: { readonly pointer: string; readonly detail: string } | null;
  readonly onChange: (draft: RoutingDraft) => void;
}) {
  const { targets, ...read } = useRouteTargets(unit, domain, "project");
  const focus = useRowFocus();
  const listProblem = problem?.pointer === "/routes" ? problem.detail : null;
  const full = draft.routes.length >= DomainRouting.MAX_ROUTES;
  const add = () => {
    onChange({
      ...draft,
      routes: [
        ...draft.routes,
        { key: crypto.randomUUID(), path: "", portId: "", stripPrefix: false },
      ],
    });
    requestAnimationFrame(() =>
      [...(focus.list.current?.querySelectorAll<HTMLInputElement>("[data-route-path]") ?? [])]
        .at(-1)
        ?.focus(),
    );
  };
  return (
    <div className="grid gap-2">
      <p className="text-xs text-muted-foreground">
        Send matching path prefixes to HTTP ports in this project. The longest matching prefix wins;
        all other paths go to this server.
      </p>
      {draft.routes.length === 0 ? null : (
        <ul ref={focus.list} className="grid gap-2" aria-label="Path routes">
          {draft.routes.map((route, index) => (
            <RouteRow
              key={route.key}
              index={index}
              route={route}
              targets={targets}
              read={read}
              error={routeError(index, problem)}
              onChange={(next) =>
                onChange({
                  ...draft,
                  routes: draft.routes.map((each) => (each.key === route.key ? next : each)),
                })
              }
              onRemove={() => {
                onChange({
                  ...draft,
                  routes: draft.routes.filter((each) => each.key !== route.key),
                });
                focus.removed(index);
              }}
            />
          ))}
        </ul>
      )}
      {listProblem === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {listProblem}
        </p>
      )}
      {domain.redirect !== null ? (
        <Callout inline tone="warning">
          Saving removes the redirect.
        </Callout>
      ) : null}
      <div className="flex items-center gap-3">
        <Button
          ref={focus.add}
          size="sm"
          className="w-fit"
          variant={draft.routes.length === 0 ? "outline" : "ghost"}
          disabled={full}
          onClick={add}
        >
          <Icon name="plus" />
          Add route
        </Button>
        {draft.routes.length === 0 ? null : (
          <span className="text-xs text-muted-foreground tabular-nums">
            {draft.routes.length} of {DomainRouting.MAX_ROUTES}
          </span>
        )}
      </div>
    </div>
  );
}

function RedirectFields({
  domain,
  draft,
  problem,
  onChange,
}: {
  readonly domain: HttpDomain;
  readonly draft: RoutingDraft;
  readonly problem: { readonly pointer: string; readonly detail: string } | null;
  readonly onChange: (draft: RoutingDraft) => void;
}) {
  const at = (pointer: string) =>
    problem?.pointer === pointer && problem.detail !== "" ? problem.detail : null;
  return (
    <>
      <Field
        label="Redirect to"
        hint="Full URL, e.g. https://www.example.org. Visitors still connect to this domain over HTTPS before being redirected."
        error={at("/redirect/to")}
      >
        {(id, describedBy) => (
          <Input
            id={id}
            aria-describedby={describedBy}
            aria-invalid={at("/redirect/to") !== null || undefined}
            className="font-mono"
            inputMode="url"
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            placeholder="https://www.example.org"
            value={draft.to}
            onChange={(event) => onChange({ ...draft, to: event.target.value })}
          />
        )}
      </Field>
      <Field label="Status">
        {(id) => (
          <Select
            id={id}
            options={STATUSES}
            value={String(draft.status)}
            onValueChange={(value) => onChange({ ...draft, status: statusOf(value) })}
          />
        )}
      </Field>
      <CheckOption
        label="Keep the path and query"
        checked={draft.preservePath}
        error={at("/redirect/preservePath")}
        onChange={(preservePath) => onChange({ ...draft, preservePath })}
      >
        Forwards <code>/docs?page=2</code> to the same path on the target URL instead of its root.
      </CheckOption>
      {domain.routes.length > 0 ? (
        <Callout inline tone="warning">
          Saving removes this domain's {plural(domain.routes.length, "path route", "path routes")}.
        </Callout>
      ) : null}
    </>
  );
}

/**
 * A domain's redirect or path routes, under a disclosure: most domains proxy every path to their
 * own port and never open it. It stays open while anything inside blocks saving.
 */
export function DomainRoutingFields({
  unit,
  domain,
  draft,
  problem,
  onChange,
}: {
  readonly unit: Unit;
  readonly domain: HttpDomain;
  readonly draft: RoutingDraft;
  readonly problem: { readonly pointer: string; readonly detail: string } | null;
  readonly onChange: (draft: RoutingDraft) => void;
}) {
  const [open, setOpen] = useState(domain.redirect !== null || domain.routes.length > 0);
  return (
    <Disclosure.Root
      open={open || problem !== null}
      onOpenChange={(next) => {
        if (next || problem === null) setOpen(next);
      }}
      className="grid"
    >
      <Disclosure.Trigger className="group/routing flex w-fit max-w-full items-center gap-2 rounded-md text-left text-sm text-muted-foreground focus-ring hover:text-foreground">
        <Icon
          name="chevronRight"
          className="size-4 shrink-0 duration-200 ease-panel group-data-[panel-open]/routing:rotate-90 motion-safe:transition-transform"
        />
        <span className="font-medium text-foreground">Redirect and path routing</span>
        <span className="truncate text-xs">{routingSummary(draft)}</span>
      </Disclosure.Trigger>
      <Disclosure.Panel>
        <div className="grid gap-4 pt-3 pb-1">
          <Pills
            label="What the domain does"
            value={draft.mode}
            choices={MODES}
            onChange={(mode) => onChange({ ...draft, mode })}
          />
          {draft.mode === "redirect" ? (
            <RedirectFields domain={domain} draft={draft} problem={problem} onChange={onChange} />
          ) : (
            <PathRoutes
              unit={unit}
              domain={domain}
              draft={draft}
              problem={problem}
              onChange={onChange}
            />
          )}
        </div>
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}
