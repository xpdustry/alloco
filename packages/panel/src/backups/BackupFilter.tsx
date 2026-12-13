import type { Schemas } from "../api/client.ts";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.tsx";
import { Menu } from "../ui/Menu.tsx";

type Backup = Schemas["Backup"];
export type BackupSelection = string | Schemas["BackupVolume"];

const transfer = (row: Backup) => row.kind === "export" || row.kind === "uploaded";

export const isRestorePoint = (row: Backup) => row.state === "done" && !transfer(row);

interface Filter {
  readonly label: string;
  readonly matches: (row: Backup) => boolean;
}

const ALL: Filter = { label: "All", matches: () => true };
const FILTERS: ReadonlyArray<Filter> = [
  ALL,
  { label: "Restore points", matches: isRestorePoint },
  { label: "Problems", matches: (row) => row.state === "failed" || row.state === "missing" },
  { label: "Manual", matches: (row) => row.kind === "manual" },
  { label: "Scheduled", matches: (row) => row.kind === "scheduled" },
  { label: "Safety", matches: (row) => row.kind === "safety" },
  { label: "Transfers", matches: transfer },
];

export const filterBackups = (rows: ReadonlyArray<Backup>, selection: BackupSelection) => {
  const key = typeof selection === "string" ? selection : selection.id;
  const volumes = Map.groupBy(rows, (row) => row.volume.id);
  // Deleting the last match must not silently switch to another volume's backups.
  if (typeof selection !== "string" && !volumes.has(key)) volumes.set(key, []);
  const options = [
    ...FILTERS.map(({ label, matches }) => ({
      key: label,
      label,
      group: "kind",
      matches,
      count: rows.filter(matches).length,
    })),
    ...Array.from(volumes, ([id, entries]) => ({
      key: id,
      label: entries[0]?.volume.name ?? (typeof selection === "string" ? id : selection.name),
      matches: (row: Backup) => row.volume.id === id,
      group: "volume",
      count: entries.length,
    })),
  ].filter(
    (option) =>
      option.key === ALL.label ||
      option.key === key ||
      (option.count > 0 && option.count < rows.length),
  );
  const selected = options.find((option) => option.key === key);
  return {
    options,
    key: selected?.key ?? ALL.label,
    label: selected?.label ?? ALL.label,
    rows: selected === undefined ? rows : rows.filter(selected.matches),
  };
};

export function BackupFilter({
  filter,
  onChange,
}: {
  readonly filter: ReturnType<typeof filterBackups>;
  readonly onChange: (choice: BackupSelection) => void;
}) {
  if (filter.options.length < 2) return null;
  return (
    <Menu
      label={`Filter backups, ${filter.label}`}
      className={cn(
        "inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-lg border px-2 text-xs hover:bg-accent max-md:h-10 @max-md:size-7 @max-md:px-0 max-md:@max-md:size-10",
        filter.key !== ALL.label && "border-primary/30 bg-primary/10 text-primary",
      )}
      align="end"
      trigger={
        <>
          <Icon name="sliders" className="size-3.5" />
          <span className="max-w-32 truncate @max-md:hidden">{filter.label}</span>
          <Icon name="chevronDown" className="size-3.5 @max-md:hidden" />
        </>
      }
      entries={filter.options.map(({ key, label, count, group }) => ({
        key,
        group,
        label: (
          <span
            className={cn(
              "flex items-center justify-between gap-5",
              key !== filter.key && "mr-5.5",
            )}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              {group === "volume" ? (
                <Icon name="disk" className="size-3.5 text-muted-foreground" />
              ) : null}
              <span className="max-w-40 truncate">{key === ALL.label ? "All entries" : label}</span>
            </span>
            <span className="text-xs text-muted-foreground tabular-nums">{count}</span>
          </span>
        ),
        current: key === filter.key,
        onSelect: () => onChange(group === "volume" ? { id: key, name: label } : key),
      }))}
    />
  );
}
