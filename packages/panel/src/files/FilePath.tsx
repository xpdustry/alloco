import type { ReactNode } from "react";

import { Button } from "../ui/Button.tsx";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Menu } from "../ui/Menu.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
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
        className="max-md:min-h-10"
        truncate
        shown={
          <span className="flex min-w-0 max-md:flex-col">
            <span className="truncate text-muted-foreground max-md:text-2xs md:hidden md:max-w-1/2 md:@xs:block">
              {path.slice(0, -name.length)}
            </span>
            <EntryName name={name} file />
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
    <Button size="icon-sm" variant="ghost" aria-label="Close file" onClick={onClose}>
      <Icon name={mobile ? "chevronLeft" : "close"} />
    </Button>
  );
  return (
    <div className="@container flex min-h-11 shrink-0 items-center gap-1 border-b px-2 max-md:min-h-13 max-md:gap-0 max-md:px-1 max-md:[&_button:not(.copy-value)]:size-10 max-md:[&_button:not(.copy-value)]:px-0">
      {mobile ? close : back}
      <FilePath path={path} />
      {children}
      {mobile ? back : close}
    </div>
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
  if (mobile && current) {
    return (
      <nav aria-label="Folder path" className="flex min-w-0 flex-1 items-center gap-1">
        <Button
          size="icon-sm"
          variant="ghost"
          className="size-10"
          aria-label={`Back to ${parent.to}`}
          onClick={() => onOpen(parent.to)}
        >
          <Icon name="chevronLeft" />
        </Button>
        <div className="min-w-0 flex-1">
          <CopyableValue
            text={path}
            what="Folder path"
            className="min-h-10"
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
      className="flex min-w-0 flex-1 items-center gap-1 font-mono text-xs max-md:pl-3"
    >
      {back}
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
            className={
              parents.length > 1 ? "hidden max-w-1/3 @md:inline-flex" : "max-w-1/3 shrink-0"
            }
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
      <CopyableValue
        text={path}
        shown={current?.part ?? root}
        what="Folder path"
        className="max-md:min-h-10"
        truncate
      />
    </nav>
  );
}
