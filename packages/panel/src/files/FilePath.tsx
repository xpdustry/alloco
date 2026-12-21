import { use, type ReactNode } from "react";

import { useShell } from "../navigation/shell.ts";
import { Button } from "../ui/Button.tsx";
import { PaneBar } from "../ui/Card.tsx";
import { CopyValue } from "../ui/CopyValue.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Menu } from "../ui/Menu.tsx";
import { ScreenHeading } from "../ui/Page.tsx";
import { PushedBar } from "../ui/ScreenHeader.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { nameOf } from "./download.ts";
import { FileScreen } from "./fileScreen.ts";
import { crumbsOf } from "./listing.ts";
import { useDropZone } from "./Transfers.tsx";
import { parentOf } from "./workspace.ts";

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
    // Its tint reaches past its text: the padding keeps that off the next button.
    <div className="min-w-0 flex-1 pr-1">
      <CopyValue
        text={path}
        what="File path"
        className="items-center"
        shown={
          // Only the directory shrinks, until the name alone is wider than the header.
          <span className="flex min-w-0 phone:flex-col">
            <span className="min-w-0 truncate text-muted-foreground phone:text-2xs">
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

interface FileFacts {
  readonly path: string;
  readonly unsaved?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
}

/** An open file's name over its folder, in a phone's header. A press on either copies the path. */
export function FileBar({
  path,
  unsaved = false,
  readOnly = false,
  children,
}: FileFacts & { readonly children?: ReactNode }) {
  return (
    <PushedBar
      title={
        <div className="flex min-w-0 items-center gap-2">
          <ScreenHeading className="min-w-0 text-xl leading-6 [@media(height<31.25rem)]:text-base">
            <EntryName name={nameOf(path) || path} file />
          </ScreenHeading>
          <span role="status" className="shrink-0 empty:hidden">
            {unsaved ? (
              <>
                <span aria-hidden className="block size-2 rounded-full bg-warning-foreground" />
                <span className="sr-only">Unsaved changes</span>
              </>
            ) : null}
          </span>
        </div>
      }
      meta={
        <>
          {readOnly ? (
            <>
              <Icon name="lock" className="size-3" />
              <span className="sr-only">Read-only</span>
            </>
          ) : null}
          <CopyValue
            text={path}
            what="File path"
            // Cut at its start: the folder it is in says more than the volume.
            shown={
              <span className="block truncate-start">
                <bdi>{parentOf(path)}</bdi>
              </span>
            }
          />
        </>
      }
      actions={children}
    />
  );
}

export function FileHeader({
  back,
  onClose,
  children,
  ...file
}: FileFacts & {
  readonly back: ReactNode;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const screen = use(FileScreen);
  if (useShell() === "phone")
    return screen === null ? null : <FileBar {...file}>{children}</FileBar>;
  return (
    <PaneBar className="@container gap-1">
      {back}
      <FilePath path={file.path} />
      <div className="flex shrink-0 toolbar-icons">
        {children}
        <Button size="toolbar-icon" variant="ghost" aria-label="Close file" onClick={onClose}>
          <Icon name="close" />
        </Button>
      </div>
    </PaneBar>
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
  const mobile = useShell() === "phone";
  const steps = crumbsOf(root, path);
  const current = steps.at(-1);
  const rootLink = { part: root, to: root };
  const parent = steps.at(-2) ?? rootLink;
  const parents = [rootLink, ...steps.slice(0, -1)];
  const zone = useDropZone(parent.to);
  if (mobile && current) {
    return (
      <nav aria-label="Folder path" className="flex min-w-0 flex-1 items-center pr-1">
        <div className="min-w-0 flex-1">
          <CopyValue
            text={path}
            what="Folder path"
            className="items-center"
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
      className="flex min-w-0 flex-1 items-center gap-1 pr-1 font-mono text-xs phone:pl-1"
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
              className="touch-pad truncate rounded px-1 text-muted-foreground focus-ring hover:bg-muted hover:text-foreground data-over:bg-primary/15 data-over:text-foreground data-over:outline-2 data-over:outline-primary"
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
      <CopyValue text={path} shown={current?.part ?? root} what="Folder path" />
    </nav>
  );
}
