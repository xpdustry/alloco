/** Uploads into any folder of a server, one file at a time, asking before replacing one. */
import { Bytes } from "@alloco/contract/pure";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import type { Schemas } from "../api/client.ts";
import {
  alreadyExists,
  ANY_VERSION,
  filesQuery,
  landingUnknown,
  useUpload,
  type SaveBase,
} from "../api/files.ts";
import { keys } from "../api/keys.ts";
import { isStale, ProblemError, problemText } from "../api/problem.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Time } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";
import { progressOf, sameEntry } from "./listing.ts";
import type { TransferStore } from "./transferStore.ts";
import { joinPath } from "./tree.ts";

type Entry = Schemas["FileEntry"];

/** Re-lists the folder on confirm so If-Match: * only overwrites an unchanged entry without downloading the file. */
function ReplaceDialog({
  unit,
  directory,
  file,
  over,
  onRelisted,
  onReplace,
  onClose,
}: {
  readonly unit: string;
  readonly directory: string;
  readonly file: File;
  readonly over: Entry | undefined;
  readonly onRelisted: (over: Entry | undefined) => void;
  readonly onReplace: (base: SaveBase) => void;
  readonly onClose: () => void;
}) {
  const path = joinPath(directory, file.name);
  const client = useQueryClient();
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const replace = async () => {
    setChecking(true);
    setError(null);
    try {
      const fresh = await client.fetchQuery({
        ...filesQuery(unit, directory),
        staleTime: 0,
        networkMode: "always",
      });
      setChecking(false);
      const now = fresh.entries.find((entry) => entry.name === file.name);
      if (now === undefined && over !== undefined) {
        // Target was deleted while the dialog was open; create it safely without overwriting anything new.
        onReplace({ createOnly: true });
      } else if (now === undefined || sameEntry(over, now)) {
        // Entry still matches what the user confirmed (or lies past the listing page limit).
        onReplace(ANY_VERSION);
      } else {
        onRelisted(now);
      }
    } catch (cause) {
      setChecking(false);
      setError(cause);
    }
  };
  return (
    <ConfirmDialog
      title={`Replace ${file.name}?`}
      confirmLabel="Replace"
      pending={checking}
      error={error}
      onClose={onClose}
      onConfirm={() => void replace()}
    >
      <p>
        <span className="font-mono text-xs wrap-anywhere text-foreground">{path}</span>{" "}
        {over === undefined ? (
          "already exists."
        ) : (
          <>
            already exists ({Bytes.format(over.size)}, modified <Time at={over.modifiedAt} />
            ).
          </>
        )}{" "}
        Uploading replaces it with {Bytes.format(file.size)} from your computer.
      </p>
    </ConfirmDialog>
  );
}

interface Asking {
  readonly directory: string;
  readonly file: File;
  readonly over: Entry | undefined;
  readonly rest: ReadonlyArray<File>;
  readonly round: number;
}

export const useUploads = (unit: string, store: TransferStore) => {
  const client = useQueryClient();
  const upload = useUpload(unit);
  const [asking, setAsking] = useState<Asking | null>(null);
  const relisted = async (directory: string, name: string) => {
    const fresh = await client
      .fetchQuery({ ...filesQuery(unit, directory), staleTime: 0 })
      .catch(() => undefined);
    return fresh?.entries.find((entry) => entry.name === name);
  };
  const ask = (directory: string, file: File, over: Entry | undefined, rest: ReadonlyArray<File>) =>
    setAsking((last) => ({ directory, file, over, rest, round: (last?.round ?? 0) + 1 }));
  const start = (directory: string, file: File, base: SaveBase, rest: ReadonlyArray<File>) => {
    const more = rest.length === 0 ? "" : ` (${rest.length} more)`;
    const say = (how: string) =>
      store.report(`Uploading ${file.name} to ${directory}: ${how}${more}`);
    say(progressOf(0, file.size));
    void upload
      .mutateAsync({
        path: joinPath(directory, file.name),
        file,
        base,
        onProgress: (sent) => say(progressOf(sent, file.size)),
        onLanding: () => say("finishing"),
      })
      .then(
        () => {
          store.report(null);
          store.land([joinPath(directory, file.name)]);
          run(directory, rest);
        },
        (error: unknown) => {
          store.report(null);
          if (!alreadyExists(error) && !isStale(error)) {
            if (landingUnknown(error)) {
              toast(
                "danger",
                `Could not confirm ${file.name} was uploaded`,
                "The node accepted it, then its progress could not be read. Refresh to see whether it is there.",
              );
            } else {
              // A body alloco did not write (a proxy's error page) is not shown.
              const detail =
                error instanceof ProblemError && error.problem.type !== "boundary"
                  ? error.detail
                  : null;
              toast("danger", `Could not upload ${file.name}`, detail ?? problemText(error));
            }
            run(directory, rest);
            return;
          }
          void client.invalidateQueries({
            queryKey: keys.fileContent(unit, joinPath(directory, file.name)),
          });
          void relisted(directory, file.name).then((over) => ask(directory, file, over, rest));
        },
      );
  };
  const run = (directory: string, files: ReadonlyArray<File>) => {
    const [file, ...rest] = files;
    if (file === undefined) {
      store.finish();
      return;
    }
    // A folder never listed here is not guessed at: the node refuses to create over a file there.
    const listed = client.getQueryData(filesQuery(unit, directory).queryKey);
    const over = listed?.entries.find((entry) => entry.name === file.name);
    if (over === undefined) start(directory, file, { createOnly: true }, rest);
    else ask(directory, file, over, rest);
  };
  const dialog =
    asking === null ? null : (
      <ReplaceDialog
        key={asking.round}
        unit={unit}
        directory={asking.directory}
        file={asking.file}
        over={asking.over}
        onRelisted={(over) => ask(asking.directory, asking.file, over, asking.rest)}
        onClose={() => {
          setAsking(null);
          run(asking.directory, asking.rest);
        }}
        onReplace={(base) => {
          setAsking(null);
          start(asking.directory, asking.file, base, asking.rest);
        }}
      />
    );
  return {
    /** Starts nothing while another batch runs. */
    run: (directory: string, files: ReadonlyArray<File>) => {
      if (files.length > 0 && store.begin("upload")) run(directory, files);
    },
    dialog,
  };
};
