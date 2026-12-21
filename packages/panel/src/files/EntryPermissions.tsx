import { FileMode } from "@alloco/contract/pure";
import { Info } from "lucide-react";

import type { Schemas } from "../api/client.ts";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "../ui/shadcn/popover.tsx";

type Entry = Pick<Schemas["FileEntry"], "name" | "type" | "mode">;

const rights = (bits: string, directory: boolean) => {
  const labels = directory
    ? ["list", bits.includes("x") ? "write" : "write (requires enter)", "enter"]
    : ["read", "write", "run"];
  return labels.filter((_, index) => bits[index] !== "-").join(", ") || "none";
};

/** Surface shared write access first. The API provides the nine basic mode bits. */
const summaryOf = (symbols: string, directory: boolean) => {
  const group = symbols.slice(3, 6);
  const others = symbols.slice(6);
  if (symbols === "---------") return "No access";
  if (group === "---" && others === "---") return "Owner only";
  if (directory && [others, group].some((bits) => bits.includes("w") && !bits.includes("x")))
    return "Custom";
  if (others.includes("w")) return "Others can write";
  if (group.includes("w")) return "Group can write";
  if (others === "r-x") return directory ? "Others can browse" : "Others can run";
  if (others === "r--") return directory ? "Others can list" : "Others can read";
  if (others === "---" && group === "r-x") return directory ? "Group can browse" : "Group can run";
  if (others === "---" && group === "r--") return directory ? "Group can list" : "Group can read";
  return "Custom";
};

export function EntryPermissions({ entry }: { readonly entry: Entry }) {
  const mode = FileMode.parseOctal(entry.mode);
  if (mode === undefined) return <span>Unavailable</span>;
  const symbols = FileMode.toSymbolic(mode);
  const directory = entry.type === "directory";
  const label = entry.type === "symlink" ? "Link mode" : summaryOf(symbols, directory);
  return (
    <Popover>
      <PopoverTrigger
        aria-label={`Permissions for ${entry.name}, ${label}`}
        className="relative -ml-1.5 inline-flex h-8 items-center gap-1 rounded-md px-1.5 whitespace-nowrap focus-ring after:absolute after:inset-x-0 after:-inset-y-1 hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground @max-lg:-my-1.5 @max-lg:h-7 @max-lg:after:top-0 @max-lg:after:-bottom-0.5"
      >
        {label} <Info aria-hidden className="size-3.5" />
      </PopoverTrigger>
      <PopoverContent align="end" className="gap-3 overflow-y-auto p-3">
        <div>
          <PopoverTitle>Basic Linux permissions</PopoverTitle>
          <p className="mt-0.5 text-xs wrap-anywhere text-muted-foreground">{entry.name}</p>
        </div>
        <dl className="grid grid-cols-3 gap-x-4 gap-y-1.5 text-xs">
          {["Owner", "Group", "Others"].map((who, index) => (
            <div className="contents" key={who}>
              <dt className="text-muted-foreground">{who}</dt>
              <dd className="col-span-2 first-letter:uppercase">
                {rights(symbols.slice(index * 3, index * 3 + 3), directory)}
              </dd>
            </div>
          ))}
        </dl>
        {entry.type === "symlink" ? (
          <p className="text-xs text-muted-foreground">The link target has its own permissions.</p>
        ) : null}
        <div className="flex items-center justify-between border-t pt-2.5 font-mono text-xs text-muted-foreground">
          <code>{symbols}</code>
          <code>{entry.mode}</code>
        </div>
      </PopoverContent>
    </Popover>
  );
}
