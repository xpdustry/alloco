import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";

import type { Schemas } from "../api/client.ts";
import { operationsQuery } from "../api/operations.ts";
import { Card } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { LoadMore } from "../ui/LoadMore.tsx";
import { Time } from "../ui/Time.tsx";
import { OperationBadge, OperationDetail } from "./OperationDetail.tsx";
import { humanize } from "./words.ts";

type Operation = Schemas["Operation"];

const actorLabel = (actor: string) => {
  if (actor === "system") return "alloco";
  if (actor.startsWith("token:")) return "an agent token";
  return "a person";
};

function OperationRow({
  operation,
  open,
  onToggle,
}: {
  readonly operation: Operation;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const done = operation.steps.filter((step) => step.state === "done").length;
  return (
    <li className="border-b border-border last:border-b-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-accent/40"
      >
        <Icon
          name="chevronRight"
          className={cn("text-muted-foreground transition-transform", open && "rotate-90")}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{humanize(operation.kind)}</span>
          <span className="block text-xs text-muted-foreground tabular-nums">
            By {actorLabel(operation.actor)}, <Time at={operation.createdAt} />, {done} of{" "}
            {operation.steps.length} {operation.steps.length === 1 ? "step" : "steps"}
          </span>
        </span>
        <OperationBadge state={operation.state} />
      </button>
      {open ? (
        <div className="border-t border-border/60 bg-background/40 px-4 py-3 pl-11">
          <OperationDetail operation={operation.id} />
        </div>
      ) : null}
    </li>
  );
}

function Rows({
  operations,
  empty,
}: {
  readonly operations: ReadonlyArray<Operation>;
  readonly empty: string;
}) {
  const [opened, setOpened] = useState<string | null>(null);
  if (operations.length === 0) return <EmptyState icon="pulse" title={empty} />;
  return (
    <ul>
      {operations.map((operation) => (
        <OperationRow
          key={operation.id}
          operation={operation}
          open={opened === operation.id}
          onToggle={() => setOpened(opened === operation.id ? null : operation.id)}
        />
      ))}
    </ul>
  );
}

export function OperationList({
  scope,
  state,
  empty = "No operations yet",
}: {
  readonly scope: string;
  readonly state?: Schemas["OperationState"];
  readonly empty?: string;
}) {
  const list = useInfiniteQuery(operationsQuery(scope, state));
  return (
    <Card>
      <Loaded query={list} className="m-3">
        {(data) => (
          <Rows operations={data.pages.flatMap((page) => page.operations)} empty={empty} />
        )}
      </Loaded>
      <LoadMore query={list} />
    </Card>
  );
}
