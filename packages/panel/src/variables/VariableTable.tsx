import { Folder, Layers2, Server } from "lucide-react";

import { anyOf, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import type { VariableOwner } from "../api/variables.ts";
import { Badge } from "../ui/Badge.tsx";
import { cn } from "../ui/cn.ts";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { SortedTable, Td, Tr } from "../ui/DataTable.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { SecretValue } from "./SecretValue.tsx";
import type { Pending, Writes } from "./VariableDialogs.tsx";

export interface VariableRow {
  readonly variable: Schemas["Variable"];
  readonly source: "Server" | "Project" | "Override";
  readonly owner: VariableOwner;
  /** The server's recipe runs a fixed value of this name in its place. */
  readonly hidden?: boolean;
}

/** Marks a variable the recipe's fixed value of the same name hides: its own value never runs. */
function HiddenMark({ name }: { readonly name: string }) {
  return (
    <Tooltip
      content={`The recipe runs a fixed value of ${name} instead, so this one has no effect.`}
      className="shrink-0"
    >
      <Badge tone="warning" size="sm">
        Hidden by recipe
      </Badge>
    </Tooltip>
  );
}

function ValueCell({ row }: { readonly row: VariableRow }) {
  const { variable, owner } = row;
  if (variable.kind === "secret") {
    return (
      <SecretValue key={`${variable.id}:${variable.revision}`} owner={owner} variable={variable} />
    );
  }
  if (!variable.value)
    return (
      <span className="text-xs text-muted-foreground italic max-md:inline-flex max-md:min-h-9 max-md:items-center">
        Empty
      </span>
    );
  return (
    <CopyableValue
      className="max-md:min-h-9 max-md:text-muted-foreground"
      text={variable.value}
      truncate
      what={`${variable.key} value`}
    />
  );
}

const SOURCES = {
  Project: { glyph: Folder, hint: "Inherited from the project." },
  Server: { glyph: Server, hint: "Defined on this server." },
  Override: {
    glyph: Layers2,
    hint: "This server uses its own value instead of the project value.",
  },
};

function Source({ source }: { readonly source: VariableRow["source"] }) {
  const { glyph: Glyph, hint } = SOURCES[source];
  return (
    <Tooltip
      content={hint}
      className={cn(
        "items-center gap-1.5 text-xs text-muted-foreground",
        source === "Override" && "text-primary",
      )}
    >
      <Glyph aria-hidden className="size-3.5" />
      {source}
    </Tooltip>
  );
}

type Act = (pending: Pending) => void;

function RowActions({
  row,
  inherited,
  gate,
  onAct,
}: {
  readonly row: VariableRow;
  readonly inherited: boolean;
  /** Whether a variable of this one's kind may be written. */
  readonly gate: Capability;
  readonly onAct: Act;
}) {
  const { variable, source } = row;
  const override = source === "Override";
  const locked = { disabled: !gate.allowed, reason: gate.reason };
  const entries: ReadonlyArray<MenuEntry> = inherited
    ? [
        {
          key: "override",
          label: "Override…",
          icon: "plus",
          ...locked,
          onSelect: () => onAct({ kind: "override", variable }),
        },
      ]
    : [
        {
          key: "edit",
          label: variable.kind === "secret" ? "Replace…" : "Edit…",
          icon: "edit",
          ...locked,
          onSelect: () => onAct({ kind: "edit", variable }),
        },
        {
          key: "remove",
          label: override ? "Use project value…" : "Remove…",
          icon: override ? "folder" : "trash",
          danger: !override,
          ...locked,
          onSelect: () => onAct({ kind: "remove", variable, override }),
        },
      ];
  return (
    <Menu
      className="max-md:size-10"
      label={`Actions for ${variable.key}`}
      align="end"
      entries={entries}
    />
  );
}

const SORTS = {
  Name: (row: VariableRow) => row.variable.key,
  Source: (row: VariableRow) => row.source,
};

export function VariableTable({
  rows,
  showSource,
  writes,
  onAct,
}: {
  readonly rows: ReadonlyArray<VariableRow>;
  readonly showSource: boolean;
  /** What may be written here, or `null` for someone who may write neither kind. */
  readonly writes: Writes | null;
  readonly onAct: Act;
}) {
  const canEdit = writes !== null;
  return (
    <SortedTable
      className="table-fixed text-xs @max-xl:block @max-xl:[&>tbody]:block @max-xl:[&>thead]:hidden"
      columns={[
        { label: "Name", className: "w-52 @2xl:w-3/10" },
        "Value",
        ...(showSource ? [{ label: "Source", className: "w-32" }] : []),
        ...(canEdit ? [{ label: "Actions", hidden: true, className: "w-14" }] : []),
      ]}
      rows={rows}
      sortBy={SORTS}
    >
      {(row) => (
        <Tr
          key={`${row.owner.id}:${row.variable.key}`}
          className="relative @max-xl:grid @max-xl:grid-cols-label-value @max-xl:items-center @max-xl:gap-x-3 @max-xl:gap-y-1 @max-xl:px-3 @max-xl:py-2 max-md:@max-xl:gap-y-0 max-md:@max-xl:px-4 max-md:@max-xl:py-1 @max-xl:[&>td]:h-auto @max-xl:[&>td]:px-0"
        >
          <Td className={cn("@max-xl:min-w-0", !showSource && "@max-xl:col-span-2")}>
            <div
              className={cn(
                "flex min-w-0 items-center gap-2",
                canEdit && !showSource && "@max-xl:me-8 max-md:@max-xl:me-10",
              )}
            >
              <CopyableValue
                className="min-w-0 max-md:min-h-10 max-md:font-semibold"
                text={row.variable.key}
                what={`${row.variable.key} name`}
                truncate
              />
              {row.hidden === true ? <HiddenMark name={row.variable.key} /> : null}
            </div>
          </Td>
          <Td className="@max-xl:col-span-2 @max-xl:row-start-2 @max-xl:min-w-0 @xl:py-2">
            <ValueCell row={row} />
          </Td>
          {showSource ? (
            <Td
              className={cn(
                "@max-xl:col-start-2 @max-xl:row-start-1",
                canEdit && "@max-xl:me-8 max-md:@max-xl:me-10",
              )}
            >
              <Source source={row.source} />
            </Td>
          ) : null}
          {writes !== null ? (
            <Td className="text-right @max-xl:absolute @max-xl:top-1.5 @max-xl:right-2.5 max-md:@max-xl:top-1 max-md:@max-xl:right-4 md:@max-xl:pointer-coarse:right-1">
              <RowActions
                row={row}
                inherited={showSource && row.source === "Project"}
                gate={
                  showSource && row.source === "Project"
                    ? anyOf(writes.value, writes.secret)
                    : writes[row.variable.kind]
                }
                onAct={onAct}
              />
            </Td>
          ) : null}
        </Tr>
      )}
    </SortedTable>
  );
}
