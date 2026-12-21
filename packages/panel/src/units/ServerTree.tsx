import { useState, type CSSProperties } from "react";

import { lookOf } from "../projects/look.ts";
import { ProjectIcon } from "../projects/ProjectIcon.tsx";
import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { Checkbox } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { Tile } from "../ui/Tile.tsx";
import {
  foundIn,
  pickedOf,
  type PickGroup,
  type PickServer,
  toggled,
  toggledGroup,
} from "./startOrder.ts";
import { KindTile } from "./UnitState.tsx";

/** Up to this many servers in all are shown at once, every project open. */
const FEW = 8;

/** One height for every row, which `rows-height` counts in. */
const ROW = "min-h-9 pointer-coarse:min-h-11";

const heightOf = (rows: number): CSSProperties & Readonly<Record<"--rows", number>> => ({
  "--rows": rows,
});

function ServerRow({
  server,
  picked,
  onToggle,
}: {
  readonly server: PickServer;
  readonly picked: boolean;
  readonly onToggle: () => void;
}) {
  const barred = server.blocked !== null && !picked;
  const note = server.blocked ?? server.from;
  return (
    <li>
      <Checkbox
        // Barred, its name fades but the reason stays readable.
        className={cn(
          "flex w-full min-w-0 rounded-md px-2 py-1 hover:bg-muted has-disabled:opacity-100",
          ROW,
          barred && "[&_[role=checkbox]]:opacity-50",
        )}
        checked={picked}
        disabled={barred}
        onCheckedChange={onToggle}
        label={
          <>
            <span className={cn("inline-flex", barred && "opacity-50")}>
              {server.unit === null ? (
                <Tile className="size-6 rounded-md [&_svg]:size-3.5">
                  <Icon name="server" />
                </Tile>
              ) : (
                <KindTile unit={server.unit} size="sm" />
              )}
            </span>
            <span className="flex min-w-0 flex-1 flex-col wrap-anywhere @sm/tree:flex-row @sm/tree:flex-wrap @sm/tree:items-baseline @sm/tree:gap-x-2">
              <span className={cn(barred && "opacity-50")}>{server.name}</span>
              {note === null ? null : <span className="text-xs text-muted-foreground">{note}</span>}
            </span>
          </>
        }
      />
    </li>
  );
}

function GroupRow({
  group,
  shown,
  selected,
  open,
  onOpenChange,
  onChange,
}: {
  readonly group: PickGroup;
  /** Those of its servers a search leaves. The checkbox and the count are for all of them. */
  readonly shown: ReadonlyArray<PickServer>;
  readonly selected: ReadonlyArray<string>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onChange: (selected: ReadonlyArray<string>) => void;
}) {
  const picked = pickedOf(group, selected);
  return (
    <li>
      <Disclosure.Root open={open} onOpenChange={onOpenChange}>
        <div className="flex min-w-0 items-stretch">
          <Checkbox
            className={cn("shrink-0 justify-center px-2 pointer-coarse:min-w-11", ROW)}
            label={<span className="sr-only">All servers in {group.name}</span>}
            checked={picked.all}
            indeterminate={picked.some}
            disabled={picked.none}
            onCheckedChange={() => onChange(toggledGroup(selected, group))}
          />
          <Disclosure.Trigger
            className={cn(
              "group flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-1 text-left text-sm focus-ring-inset hover:bg-muted",
              ROW,
            )}
          >
            {group.project === null ? (
              <Tile className="size-6 rounded-md [&_svg]:size-3.5">
                <Icon name="share" />
              </Tile>
            ) : (
              <ProjectIcon look={lookOf(group.project)} className="size-6 [&_svg]:size-3.5" />
            )}
            <span className="min-w-0 flex-1 font-medium wrap-anywhere">{group.name}</span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {picked.count} of {group.servers.length}
            </span>
            <Icon
              name="chevronRight"
              className="text-muted-foreground group-data-[panel-open]:rotate-90 motion-safe:transition-transform"
            />
          </Disclosure.Trigger>
        </div>
        <Disclosure.Panel>
          <ul aria-label={group.name} className="ml-4 border-l pl-1 pointer-coarse:ml-5.5">
            {shown.map((server) => (
              <ServerRow
                key={server.id}
                server={server}
                picked={selected.includes(server.id)}
                onToggle={() => onChange(toggled(selected, server.id))}
              />
            ))}
          </ul>
        </Disclosure.Panel>
      </Disclosure.Root>
    </li>
  );
}

/**
 * Picks servers by project: a checkbox for each server and one for all of a project, beside a button
 * that folds it. A search opens what it finds and leaves the folds as they were. The list keeps its
 * height throughout, so nothing under it moves.
 */
export function ServerTree({
  label,
  groups,
  selected,
  loading = false,
  failed = false,
  onChange,
}: {
  readonly label: string;
  readonly groups: ReadonlyArray<PickGroup>;
  readonly selected: ReadonlyArray<string>;
  readonly loading?: boolean;
  readonly failed?: boolean;
  readonly onChange: (selected: ReadonlyArray<string>) => void;
}) {
  const [search, setSearch] = useState("");
  const [started] = useState(selected);
  const [folds, setFolds] = useState<ReadonlyMap<string, boolean>>(new Map());
  /** Folds made among a search's results, which go with it. */
  const [searchFolds, setSearchFolds] = useState<ReadonlyMap<string, boolean>>(new Map());
  const searching = search.trim() !== "";
  const servers = groups.reduce((sum, group) => sum + group.servers.length, 0);
  const isOpen = (group: PickGroup) =>
    searching
      ? (searchFolds.get(group.id) ?? true)
      : (folds.get(group.id) ??
        (servers <= FEW || group.servers.some((server) => started.includes(server.id))));
  const fold = (id: string, open: boolean) =>
    searching
      ? setSearchFolds(new Map([...searchFolds, [id, open]]))
      : setFolds(new Map([...folds, [id, open]]));
  const found = foundIn(groups, search);
  if (groups.length === 0 && !loading && !failed) {
    return <p className="text-sm text-muted-foreground">No other servers available.</p>;
  }
  return (
    <div className="@container/tree flex min-w-0 flex-col gap-2">
      <QuickFilter
        initialFocus
        label="Find a project or server"
        value={search}
        onChange={(next) => {
          setSearch(next);
          setSearchFolds(new Map());
        }}
      />
      <ScrollArea
        className="rows-height rounded-lg border"
        viewportClassName="overscroll-contain p-1"
        style={heightOf(groups.length + servers)}
      >
        <ul aria-label={label}>
          {found.map((shown) => (
            <GroupRow
              // A search and the full list each draw their own, so a fold does not play as one types.
              key={`${searching ? "found" : "all"}:${shown.id}`}
              group={groups.find((group) => group.id === shown.id) ?? shown}
              shown={shown.servers}
              selected={selected}
              open={isOpen(shown)}
              onOpenChange={(open) => fold(shown.id, open)}
              onChange={onChange}
            />
          ))}
        </ul>
        {failed ? (
          <p role="alert" className="p-2 text-sm text-destructive">
            Some servers could not be loaded.
          </p>
        ) : null}
        {loading ? (
          <p role="status" className="p-2 text-sm text-muted-foreground">
            Loading servers…
          </p>
        ) : null}
        {found.length === 0 && !loading && !failed ? (
          <p role="status" className="p-4 text-center text-sm text-muted-foreground">
            No matching servers.
          </p>
        ) : null}
      </ScrollArea>
      <p role="status" className="text-xs text-muted-foreground tabular-nums">
        {selected.length} selected
      </p>
    </div>
  );
}
