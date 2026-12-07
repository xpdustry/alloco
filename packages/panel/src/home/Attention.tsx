import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ChevronRight, CircleAlert, Inbox, OctagonX, TriangleAlert } from "lucide-react";

import { requestsQuery } from "../api/auth.ts";
import type { Schemas } from "../api/client.ts";
import { operationsQuery } from "../api/operations.ts";
import { answered, type Failure, remoteOf } from "../api/remote.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { humanize } from "../operations/OperationDetail.tsx";
import type { ProjectUnits } from "../projects/orgUnits.ts";
import { Card, CardHeader } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Badge } from "../ui/reui/badge.tsx";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "../ui/shadcn/item.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";

type Tone = "bad" | "warn" | "ask";

interface Attention {
  readonly key: string;
  readonly tone: Tone;
  readonly title: string;
  readonly badge: string;
  readonly detail: string | null;
  readonly to: string;
}

const ICON = { bad: OctagonX, warn: TriangleAlert, ask: Inbox } as const;
const TONE: Readonly<Record<Tone, string>> = {
  bad: "bg-destructive/15 text-destructive-foreground",
  warn: "bg-warning/15 text-warning",
  ask: "bg-primary/10 text-primary",
};

const unitOfScope = (scope: string) =>
  scope.startsWith("unit:") ? scope.slice("unit:".length) : null;

const requestsItem = (asked: number): ReadonlyArray<Attention> =>
  asked === 0
    ? []
    : [
        {
          key: "requests",
          tone: "ask",
          title: `${asked} pending agent request${asked === 1 ? "" : "s"}`,
          badge: "Pending approval",
          detail: null,
          to: paths.approvals,
        },
      ];

const haltedItem =
  (org: string) =>
  (unit: Schemas["Unit"]): Attention => ({
    key: unit.id,
    tone: "bad",
    title: unit.name,
    badge: "Halted",
    detail: unit.runtime.cause,
    to: paths.server(org, unit.id),
  });

const operationItem =
  (org: string, names: ReadonlyMap<string, string>) =>
  (operation: Schemas["Operation"]): Attention => {
    const unit = unitOfScope(operation.scope);
    const kind = humanize(operation.kind);
    return {
      key: operation.id,
      tone: "warn",
      title: (unit === null ? undefined : names.get(unit)) ?? kind,
      badge: "Action required",
      detail: operation.error ?? kind,
      to: unit === null ? paths.home(org) : paths.server(org, unit, "history"),
    };
  };

interface AttentionRead {
  readonly items: ReadonlyArray<Attention>;
  readonly pending: boolean;
  readonly failures: ReadonlyArray<Failure>;
}

const useAttention = (org: string, rows: ReadonlyArray<ProjectUnits>): AttentionRead => {
  const requests = remoteOf(useQuery(requestsQuery), (data) => data.requests);
  const stuck = remoteOf(
    useInfiniteQuery(operationsQuery(`org:${org}`, "needs_attention")),
    (data) => data.pages.flatMap((page) => page.operations),
  );
  const reads = [requests, stuck, ...rows.map((row) => row.read)];
  const units = rows.flatMap((row) => row.units ?? []);
  const names = new Map(units.map((unit) => [unit.id, unit.name]));
  const asked = (answered(requests) ? requests.data : []).filter(
    (request) => request.state === "asked",
  );
  return {
    items: [
      ...requestsItem(asked.length),
      ...units.filter((unit) => unit.observedState === "halted").map(haltedItem(org)),
      ...(answered(stuck) ? stuck.data : []).map(operationItem(org, names)),
    ],
    pending: reads.some((read) => read.state === "loading"),
    failures: reads.flatMap((read) => (read.state === "failed" ? [read] : [])),
  };
};

function AttentionItem({ item }: { readonly item: Attention }) {
  const Glyph = ICON[item.tone];
  return (
    <Item size="sm" className="h-16 flex-nowrap rounded-none px-4" render={<Link to={item.to} />}>
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              role="img"
              aria-label={item.badge}
              className={cn(
                "flex size-8 shrink-0 items-center justify-center rounded-md [&_svg]:size-4",
                TONE[item.tone],
              )}
            />
          }
        >
          <Glyph aria-hidden />
        </TooltipTrigger>
        <TooltipContent>{item.badge}</TooltipContent>
      </Tooltip>
      <ItemContent className="min-w-0 gap-0.5">
        <ItemTitle className="w-full min-w-0">
          <span className="truncate">{item.title}</span>
        </ItemTitle>
        {item.detail === null ? null : (
          <ItemDescription className="truncate">{item.detail}</ItemDescription>
        )}
      </ItemContent>
      <ItemActions>
        <ChevronRight className="size-4 text-muted-foreground" />
      </ItemActions>
    </Item>
  );
}

function Quiet({ pending }: { readonly pending: boolean }) {
  if (pending) {
    return (
      <div className="grid place-items-center p-6">
        <Spinner />
      </div>
    );
  }
  return (
    <p className="flex items-center gap-2 px-4 py-6 text-sm text-muted-foreground">
      <CircleAlert className="size-4" />
      No issues or pending requests.
    </p>
  );
}

function Count({ items, known }: { readonly items: number; readonly known: boolean }) {
  if (items === 0 && !known) return null;
  return (
    <Badge
      variant={items > 0 ? "destructive-light" : "secondary"}
      size="sm"
      className="tabular-nums"
    >
      {items}
    </Badge>
  );
}

function Items({
  items,
  pending,
  failed,
}: {
  readonly items: ReadonlyArray<Attention>;
  readonly pending: boolean;
  readonly failed: boolean;
}) {
  if (items.length === 0) return failed ? null : <Quiet pending={pending} />;
  return (
    <ItemGroup className="gap-0 divide-y has-data-[size=sm]:gap-0">
      {items.map((item) => (
        <AttentionItem key={item.key} item={item} />
      ))}
    </ItemGroup>
  );
}

export function NeedsYou({
  org,
  rows,
}: {
  readonly org: string;
  readonly rows: ReadonlyArray<ProjectUnits>;
}) {
  const { items, pending, failures } = useAttention(org, rows);
  const [failure] = failures;
  return (
    <Card>
      <CardHeader
        title={
          <>
            Needs attention
            <Count items={items.length} known={!pending && failure === undefined} />
          </>
        }
      />
      {failure === undefined ? null : (
        <ProblemBanner
          className="m-4"
          error={failure.error}
          title="Could not load all attention items"
          onRetry={() => {
            for (const { retry } of failures) retry();
          }}
        />
      )}
      <Items items={items} pending={pending} failed={failure !== undefined} />
    </Card>
  );
}
