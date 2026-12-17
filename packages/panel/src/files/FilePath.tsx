import type { ReactNode } from "react";

import { Button } from "../ui/Button.tsx";
import { HeaderBar } from "../ui/Card.tsx";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Menu } from "../ui/Menu.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { nameOf } from "./download.ts";
import { crumbsOf } from "./listing.ts";
import { useDropZone } from "./Transfers.tsx";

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

// Reserve the full touch hit area in the header without inflating the visible path surface.
const PATH_CONTROL =
  "relative min-h-8 min-w-11 px-2 py-1 before:absolute before:hidden max-md:before:block [@media(any-pointer:coarse)]:before:block before:inset-x-0 before:top-1/2 before:min-h-11 before:-translate-y-1/2";

/** Leave the filename visible on small screens. Copy always includes its directory. */
export function FilePath({ path }: { readonly path: string }) {
  const name = nameOf(path) || path;
  return (
    <div className="min-w-0 flex-1">
      <CopyableValue
        text={path}
        what="File path"
        className={PATH_CONTROL}
        truncate
        shown={
          // Only the directory shrinks, until the name alone is wider than the header.
          <span className="flex min-w-0 max-md:flex-col">
            <span className="min-w-0 truncate text-muted-foreground max-md:text-2xs">
              {path.slice(0, -name.length)}
            </span>
            <span data-slot="file-name" className="max-w-full shrink-0">
              <EntryName name={name} file />
            </span>
          </span>
        }
      />
    </div>
  );
}

export function FileHeader({
  path,
  back,
  onClose,
  children,
}: {
  readonly path: string;
  readonly back: ReactNode;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const mobile = useIsMobile();
  const close = (
    <Button size="toolbar-icon" variant="ghost" aria-label="Close file" onClick={onClose}>
      <Icon name={mobile ? "chevronLeft" : "close"} />
    </Button>
  );
  return (
    <HeaderBar className="@container gap-1 px-2 max-md:gap-0 max-md:px-1">
      {mobile ? close : back}
      <FilePath path={path} />
      <div className="flex shrink-0 toolbar-icons">
        {children}
        {mobile ? back : close}
      </div>
    </HeaderBar>
  );
}

export function FolderPath({
  root,
  back,
  path,
  onOpen,
}: {
  readonly root: string;
  readonly back: ReactNode;
  readonly path: string;
  readonly onOpen: (path: string) => void;
}) {
  const mobile = useIsMobile();
  const steps = crumbsOf(root, path);
  const current = steps.at(-1);
  const rootLink = { part: root, to: root };
  const parent = steps.at(-2) ?? rootLink;
  const parents = [rootLink, ...steps.slice(0, -1)];
  const zone = useDropZone(parent.to);
  if (mobile && current) {
    return (
      <nav aria-label="Folder path" className="flex min-w-0 flex-1 items-center">
        <Button
          size="toolbar-icon"
          variant="ghost"
          aria-label={`Back to ${parent.to}`}
          onClick={() => onOpen(parent.to)}
        >
          <Icon name="chevronLeft" />
        </Button>
        <div className="min-w-0 flex-1">
          <CopyableValue
            text={path}
            what="Folder path"
            className={PATH_CONTROL}
            truncate
            shown={
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-2xs text-muted-foreground">{parent.to}/</span>
                <span className="truncate">{current.part}</span>
              </span>
            }
          />
        </div>
      </nav>
    );
  }
  return (
    <nav
      aria-label="Folder path"
      className="flex min-w-0 flex-1 items-center gap-1 font-mono text-xs max-md:pl-1"
    >
      {back}
      {current === undefined ? null : (
        <>
          {parents.length > 1 ? (
            <Menu
              label="Parent folders"
              toolbar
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
            className={
              parents.length > 1 ? "hidden max-w-1/3 @md:inline-flex" : "max-w-1/3 shrink-0"
            }
          >
            <button
              type="button"
              {...zone.target}
              data-over={zone.over || undefined}
              className="truncate rounded px-1 text-muted-foreground focus-ring hover:bg-muted hover:text-foreground data-over:bg-primary/15 data-over:text-foreground data-over:outline-2 data-over:outline-primary"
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
      <CopyableValue
        text={path}
        shown={current?.part ?? root}
        hint={current ? path : "Copy folder path"}
        what="Folder path"
        className={PATH_CONTROL}
        truncate
      />
    </nav>
  );
}
