import { Bytes } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import { orgsQuery, useOrgUsageIfReadable } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { OrgMark } from "../navigation/OrgMark.tsx";
import { paths } from "../navigation/router.ts";
import { metaOf } from "../navigation/routes.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Meter } from "../ui/Meter.tsx";
import { Page } from "../ui/Page.tsx";
import { BUDGET_FIELDS, budgetWords, type BudgetKey } from "./budget.ts";
import { NewOrgDialog } from "./NewOrgDialog.tsx";

const shortAmount = (budget: Schemas["Budget"], key: BudgetKey) => {
  const value = budget[key];
  return key === "cpuMillis" || value === null
    ? budgetWords(budget, key)
    : Bytes.format(value * Bytes.MiB);
};

function Resource({
  org,
  field,
  held,
}: {
  readonly org: Schemas["Organisation"];
  readonly field: { readonly key: BudgetKey; readonly label: string };
  readonly held: Schemas["Held"] | undefined;
}) {
  const cap = org.budget[field.key];
  const holding = held?.[field.key];
  return (
    <div className="flex min-w-0 flex-col gap-1 text-xs">
      <span className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <span className="text-muted-foreground">{field.label}</span>
        <span className="tabular-nums">
          {held === undefined ? (
            shortAmount(org.budget, field.key)
          ) : (
            <>
              {shortAmount(held, field.key)}
              <span className="text-muted-foreground">
                {cap === null ? " (unlimited)" : ` of ${shortAmount(org.budget, field.key)}`}
              </span>
            </>
          )}
        </span>
      </span>
      {cap === null || holding === undefined ? (
        <span aria-hidden className="h-1.5" />
      ) : (
        <Meter value={holding} max={cap} label={`${org.name} ${field.label} reserved`} />
      )}
    </div>
  );
}

function OrgRow({
  org,
  current,
  fresh,
}: {
  readonly org: Schemas["Organisation"];
  readonly current: boolean;
  readonly fresh: boolean;
}) {
  const held = useOrgUsageIfReadable(org.id).usage?.held;
  return (
    <li>
      <Link
        to={paths.home(org.id)}
        aria-current={current ? "page" : undefined}
        className={cn(
          "flex flex-col gap-3 px-4 py-3 transition-colors hover:bg-muted/40 @4xl:flex-row @4xl:items-center @4xl:gap-6",
          fresh && "bg-primary/5 ring-1 ring-primary/30 ring-inset",
        )}
      >
        <span className="flex min-w-0 items-center gap-3 @4xl:flex-1">
          <OrgMark id={org.id} name={org.name} />
          <span className="truncate font-medium">{org.name}</span>
          {current ? <Badge tone="info">Current</Badge> : null}
          {fresh ? <Badge tone="success">New</Badge> : null}
        </span>
        <span className="grid gap-2 @xl:grid-cols-3 @xl:gap-4 @4xl:w-xl @4xl:shrink-0">
          {BUDGET_FIELDS.map((field) => (
            <Resource key={field.key} org={org} field={field} held={held} />
          ))}
        </span>
        <Icon name="chevronRight" className="hidden text-muted-foreground @4xl:block" />
      </Link>
    </li>
  );
}

export function OrgsPage({ current }: { readonly current: string | null }) {
  const orgs = useQuery(orgsQuery);
  const create = useCapability({ action: "org.create", targets: {} });
  const [adding, setAdding] = useState(false);
  const [fresh, setFresh] = useState<string | null>(null);
  return (
    <Page title="Organisations" up={metaOf({ page: "orgs" }).parent}>
      <Card className="@container">
        <CardHeader
          title="Budgets"
          count={orgs.data?.organisations.length}
          actions={
            create.allowed ? (
              <Button size="sm" variant="default" onClick={() => setAdding(true)}>
                <Icon name="plus" />
                New organisation
              </Button>
            ) : undefined
          }
        />
        <Loaded query={orgs} className="m-4">
          {({ organisations }) =>
            organisations.length === 0 ? (
              <EmptyState icon="folder" title="No organisations yet">
                Ask an organisation owner for an invite link.
              </EmptyState>
            ) : (
              <ul className="divide-y divide-border/60">
                {organisations.map((org) => (
                  <OrgRow
                    key={org.id}
                    org={org}
                    current={org.id === current}
                    fresh={org.id === fresh}
                  />
                ))}
              </ul>
            )
          }
        </Loaded>
      </Card>
      {adding ? (
        <NewOrgDialog onCreated={(made) => setFresh(made.id)} onClose={() => setAdding(false)} />
      ) : null}
    </Page>
  );
}
