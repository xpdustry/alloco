import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";

import type { Schemas } from "../api/client.ts";
import { operationsQuery } from "../api/operations.ts";
import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Select } from "../ui/Field.tsx";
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
  onOpenChange,
}: {
  readonly operation: Operation;
  readonly open: boolean;
  readonly onOpenChange: (next: boolean) => void;
}) {
  const done = operation.steps.filter((step) => step.state === "done").length;
  return (
    <Disclosure.Root
      render={<li />}
      open={open}
      onOpenChange={onOpenChange}
      className="border-b border-border last:border-b-0"
    >
      <Disclosure.Trigger className="flex w-full items-center gap-3 px-4 py-2.5 text-left focus-ring-inset transition-colors hover:bg-accent/40">
        <Icon
          name="chevronRight"
          className={cn(
            "text-muted-foreground duration-200 ease-panel motion-safe:transition-transform",
            open && "rotate-90",
          )}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{humanize(operation.kind)}</span>
          <span className="block text-xs text-muted-foreground tabular-nums">
            By {actorLabel(operation.actor)}, <Time at={operation.createdAt} />, {done} of{" "}
            {operation.steps.length} {operation.steps.length === 1 ? "step" : "steps"}
          </span>
        </span>
        <OperationBadge state={operation.state} />
      </Disclosure.Trigger>
      <Disclosure.Panel>
        <div className="border-t border-border/60 bg-background/40 px-4 py-3 pl-11">
          <OperationDetail operation={operation.id} known={operation} />
        </div>
      </Disclosure.Panel>
    </Disclosure.Root>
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
          onOpenChange={(next) => {
            if (next) setOpened(operation.id);
            else if (opened === operation.id) setOpened(null);
          }}
        />
      ))}
    </ul>
  );
}

const states = [
  { value: "", label: "All operations" },
  { value: "running", label: "Running" },
  { value: "needs_attention", label: "Needs attention" },
  { value: "done", label: "Done" },
  { value: "failed", label: "Failed" },
  { value: "cancelled", label: "Cancelled" },
] as const;

export function OperationList({ scope }: { readonly scope: string }) {
  const [filter, setFilter] = useState("");
  const state = states.find((option) => option.value === filter)?.value;
  const list = useInfiniteQuery(operationsQuery(scope, state === "" ? undefined : state));
  return (
    <>
      <div className="flex items-center border-b px-4 py-2">
        <Select
          className="w-44"
          aria-label="Operation status"
          options={states}
          value={filter}
          onValueChange={setFilter}
        />
      </div>
      <Loaded query={list} className="m-3">
        {(data) => (
          <Rows
            operations={data.pages.flatMap((page) => page.operations)}
            empty={filter === "" ? "No operations yet" : "No matching operations"}
          />
        )}
      </Loaded>
      <LoadMore query={list} />
    </>
  );
}
