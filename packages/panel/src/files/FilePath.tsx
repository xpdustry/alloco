import { CopyableValue } from "../ui/CopyButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Menu } from "../ui/Menu.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { nameOf } from "./download.ts";
import { crumbsOf } from "./listing.ts";

/** Long names should still identify the file type, especially on phones. */
export function EntryName({ name, file }: { readonly name: string; readonly file: boolean }) {
  const dot = file && name.length > 16 ? name.lastIndexOf(".") : -1;
  const end = dot > 4 && name.slice(dot - 4, dot) === ".tar" ? dot - 4 : dot;
  const split = end > 0 && name.length - end <= Math.min(12, end) ? end : name.length;
  return (
    <span className="flex min-w-0">
      <span className="truncate">{name.slice(0, split)}</span>
      {split === name.length ? null : (
        <span className="max-w-1/2 shrink-0 truncate">{name.slice(split)}</span>
      )}
    </span>
  );
}

/** Leave the filename visible on small screens. Copy always includes its directory. */
export function FilePath({ path }: { readonly path: string }) {
  const name = nameOf(path) || path;
  return (
    <div className="@container min-w-0 flex-1">
      <CopyableValue
        text={path}
        what="File path"
        truncate
        shown={
          <span className="flex min-w-0">
            <span className="hidden max-w-1/2 truncate text-muted-foreground @xs:block">
              {path.slice(0, -name.length)}
            </span>
            <EntryName name={name} file />
          </span>
        }
      />
    </div>
  );
}

export function FolderPath({
  root,
  path,
  onOpen,
}: {
  readonly root: string;
  readonly path: string;
  readonly onOpen: (path: string) => void;
}) {
  const steps = crumbsOf(root, path);
  const current = steps.at(-1);
  const rootLink = { part: root, to: root };
  const parent = steps.at(-2) ?? rootLink;
  const parents = [rootLink, ...steps.slice(0, -1)];
  return (
    <nav
      aria-label="Folder path"
      className="flex min-w-0 flex-1 items-center gap-1 font-mono text-xs"
    >
      {current === undefined ? null : (
        <>
          {parents.length > 1 ? (
            <Menu
              label="Parent folders"
              entries={parents.toReversed().map(({ to, part }) => ({
                key: to,
                label: <span className="block max-w-48 truncate">{part}</span>,
                icon: "folder",
                onSelect: () => onOpen(to),
              }))}
            />
          ) : null}
          <Tooltip
            content={parent.to}
            className={parents.length > 1 ? "hidden max-w-1/3 @md:inline-flex" : "max-w-1/3"}
          >
            <button
              type="button"
              className="truncate rounded px-1 text-muted-foreground focus-ring hover:bg-muted hover:text-foreground"
              onClick={() => onOpen(parent.to)}
            >
              <span className="@max-md:sr-only">{parent.part}</span>
              <Icon name="chevronLeft" className="@md:hidden" />
            </button>
          </Tooltip>
          <Icon
            name="chevronRight"
            className="size-3 shrink-0 text-muted-foreground @max-md:hidden"
          />
        </>
      )}
      <CopyableValue text={path} shown={current?.part ?? root} what="Folder path" truncate />
    </nav>
  );
}
