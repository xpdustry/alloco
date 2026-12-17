import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";

import type { Schemas } from "../api/client.ts";
import { filesQuery } from "../api/files.ts";
import { Button } from "../ui/Button.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { EntryGlyph } from "./Glyph.tsx";
import { itemsOf, sorted } from "./listing.ts";
import { useTransfers, useTransferState } from "./Transfers.tsx";
import { joinPath } from "./tree.ts";
import { parentOf } from "./workspace.ts";

type Entry = Schemas["FileEntry"];

export function MoveDialog({
  unit,
  root,
  directory,
  entries,
  onClose,
}: {
  readonly unit: string;
  readonly root: string;
  readonly directory: string;
  readonly entries: ReadonlyArray<Entry>;
  readonly onClose: () => void;
}) {
  const { plan, move } = useTransfers();
  const [at, setAt] = useState(directory);
  const listing = useQuery(filesQuery(unit, at));
  const picker = useRef<HTMLDivElement>(null);
  const paths = entries.map((entry) => joinPath(directory, entry.name));
  const moves = plan(paths, at);
  const running = useTransferState((state) => state.running);
  const listed = listing.error === null && listing.data !== undefined;
  const [only, ...others] = entries;
  const what = only !== undefined && others.length === 0 ? only.name : itemsOf(entries.length);
  const go = (to: string) => {
    setAt(to);
    // The folder pressed leaves with its listing: keep the keyboard in the picker.
    picker.current?.focus();
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={<span className="wrap-anywhere">Move {what}</span>}
      description="Open the folder to move to. Nothing there is replaced."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <GatedButton
            gate={{
              allowed: running === null,
              reason: `Wait for the current ${running ?? "move"} to finish.`,
            }}
            variant="default"
            disabled={moves === null || !listed}
            onClick={() => {
              if (moves === null) return;
              onClose();
              move(moves);
            }}
          >
            Move here
          </GatedButton>
        </>
      }
    >
      <div
        ref={picker}
        role="group"
        aria-label={`Folders in ${at}`}
        tabIndex={-1}
        className="overflow-hidden rounded-md border outline-none"
      >
        <div className="flex min-h-11 items-center gap-1 border-b px-2">
          <Button
            size="toolbar-icon"
            variant="ghost"
            aria-label="Parent folder"
            disabled={at === root}
            onClick={() => go(parentOf(at))}
          >
            <Icon name="chevronLeft" />
          </Button>
          <span role="status" className="min-w-0 flex-1 font-mono text-xs wrap-anywhere">
            {at}
          </span>
        </div>
        <div className="h-64 overflow-y-auto p-1">
          <Loaded query={listing} className="m-2">
            {(data) => {
              const folders = sorted(data.entries.filter((entry) => entry.type === "directory"));
              return (
                <>
                  {folders.map((folder) => {
                    const path = joinPath(at, folder.name);
                    return (
                      <button
                        key={folder.name}
                        type="button"
                        disabled={paths.includes(path)}
                        className="flex min-h-9 w-full items-center gap-2 rounded-md px-2 text-left text-sm focus-ring-inset hover:bg-muted disabled:pointer-events-none disabled:opacity-50 pointer-coarse:min-h-11"
                        onClick={() => go(path)}
                      >
                        <EntryGlyph shape="folder" name={folder.name} />
                        <span className="min-w-0 flex-1 truncate">{folder.name}</span>
                        <Icon name="chevronRight" className="text-muted-foreground" />
                      </button>
                    );
                  })}
                  {folders.length === 0 ? (
                    <p className="px-2 py-3 text-xs text-muted-foreground">No folders in here.</p>
                  ) : null}
                  {data.truncated ? (
                    <p className="px-2 py-3 text-xs text-muted-foreground">
                      This folder has too many items to list. Some folders may be missing.
                    </p>
                  ) : null}
                </>
              );
            }}
          </Loaded>
        </div>
      </div>
    </Dialog>
  );
}
