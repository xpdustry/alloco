import { Archives, Bytes, Retention } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { awaitOperation, operationEnd, operationQuery } from "../api/operations.ts";
import { ProblemError } from "../api/problem.ts";
import {
  backupArchiveHref,
  backupsQuery,
  useExportVolume,
  useRecheckUpload,
  useRestoreBackup,
  useUploadArchive,
} from "../api/storage.ts";
import { OperationDetail } from "../operations/OperationDetail.tsx";
import { announce } from "../ui/Announcer.tsx";
import { Button } from "../ui/Button.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Checkbox } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import type { MenuEntry } from "../ui/Menu.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Alert, AlertDescription } from "../ui/reui/alert.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { Time, useNow } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";

type Volume = Schemas["Volume"];

const listed = (names: ReadonlyArray<string>) =>
  names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

const serversOf = (volume: Volume) => [
  ...new Set(volume.mounters.map((mounter) => mounter.unitName)),
];

/** A volume no server prepared yet holds nothing, so the import skips the safety backup. */
const holdsData = (volume: Volume) =>
  volume.allocation !== null && volume.allocation.quota !== null;

/** What the import will do to `volume`, spelled out before anything is sent. */
const consequenceOf = (volume: Volume) => {
  const lands = `All files in ${volume.name} will be deleted and replaced with the archive. Managed files are written again when its servers start.`;
  return holdsData(volume) ? `${lands} A safety backup is taken first.` : lands;
};

const restartHint = (servers: ReadonlyArray<string>, startAgain: boolean) =>
  startAgain
    ? `${listed(servers)} will stop during the import and start again once files are extracted.`
    : `${listed(servers)} will stay stopped after the import finishes.`;

/**
 * Why `file` cannot be sent as chosen, before the server has to say so. Bounded by the most the
 * server allows (the whole cap), so it never refuses what alloco takes.
 */
const refusalOf = (volume: Volume, file: File | null) => {
  if (file === null) return null;
  if (file.size === 0) return `${file.name} is empty.`;
  const limit = Math.min(Archives.archiveRoomOf(volume.capBytes), Retention.UPLOAD_MAX_BYTES);
  if (file.size > limit) {
    return `${file.name} is larger than the ${Bytes.format(limit)} archive ${volume.name} can take.`;
  }
  return null;
};

const percentOf = (sent: number, size: number) =>
  size === 0 ? 100 : Math.min(100, Math.floor((sent / size) * 100));

function UploadProgress({ file, sent }: { readonly file: File; readonly sent: number }) {
  const percent = percentOf(sent, file.size);
  return (
    <div className="flex flex-col gap-1.5">
      <div
        role="progressbar"
        aria-label={`Uploading ${file.name}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full rounded-full bg-primary transition-all"
          style={{ width: `${percent}%` }}
        />
      </div>
      <p className="flex justify-between gap-3 text-xs text-muted-foreground tabular-nums">
        <span>
          {Bytes.format(sent)} of {Bytes.format(file.size)}
        </span>
        <span>{percent}%</span>
      </p>
    </div>
  );
}

function ArchivePicker({
  file,
  disabled,
  onPick,
}: {
  readonly file: File | null;
  readonly disabled: boolean;
  readonly onPick: (file: File | null) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const chooser = useRef<HTMLButtonElement>(null);
  return (
    <div className="flex flex-col gap-2">
      {file === null ? (
        <p className="text-xs text-muted-foreground">
          Supports .tar, .tar.gz, .tar.zst, .tar.xz, .tar.bz2, or .zip
        </p>
      ) : (
        <div className="flex min-w-0 items-center gap-2 rounded-md border px-3 py-2">
          <Icon name="archive" className="shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 font-mono text-xs wrap-anywhere text-foreground">
            {file.name}
            <span className="ml-2 whitespace-nowrap text-muted-foreground">
              {Bytes.format(file.size)}
            </span>
          </span>
          <Button
            variant="ghost"
            size="icon-xs"
            className="touch-target"
            aria-label="Clear archive"
            disabled={disabled}
            onClick={() => {
              onPick(null);
              // The clear button unmounts with the file; keep focus in the dialog.
              chooser.current?.focus();
            }}
          >
            <Icon name="close" />
          </Button>
        </div>
      )}
      <Button
        ref={chooser}
        variant="outline"
        size="sm"
        className="touch-target self-start"
        disabled={disabled}
        onClick={() => picker.current?.click()}
      >
        {file === null ? "Choose archive…" : "Change archive…"}
      </Button>
      <input
        ref={picker}
        type="file"
        hidden
        accept=".tar,.tar.gz,.tgz,.tar.xz,.txz,.tar.zst,.tzst,.tar.bz2,.tbz2,.zip"
        onChange={(event) => {
          onPick(event.target.files?.[0] ?? null);
          event.target.value = "";
        }}
      />
    </div>
  );
}

function ImportOptions({
  volume,
  startAgain,
  disabled,
  onStartAgain,
}: {
  readonly volume: Volume;
  readonly startAgain: boolean;
  readonly disabled: boolean;
  readonly onStartAgain: (startAgain: boolean) => void;
}) {
  const servers = serversOf(volume);
  return (
    <>
      {servers.length === 0 ? null : (
        <Checkbox
          label={
            <span>
              Restart {listed(servers)} after importing
              <span className="block text-xs text-muted-foreground">
                {restartHint(servers, startAgain)}
              </span>
            </span>
          }
          checked={startAgain}
          disabled={disabled}
          onCheckedChange={(checked) => onStartAgain(checked)}
        />
      )}
    </>
  );
}

type Backup = Schemas["Backup"];

/**
 * Where an import stands. Once the whole archive is sent, alloco may keep it whatever the panel
 * does, so cancelling stops there; an upload whose answer was lost is `lost`. A stored upload is
 * restored at once, and stays `uploaded` if that restore is refused, to try again.
 */
type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "uploading" }
  | { readonly kind: "awaiting" }
  | { readonly kind: "lost" }
  | { readonly kind: "uploaded"; readonly backup: Backup }
  | { readonly kind: "restoring"; readonly operationId: string };

const IDLE: Phase = { kind: "idle" };

const importTitle = (volume: Volume, phase: Phase, refused: boolean, state: string | undefined) => {
  switch (phase.kind) {
    case "idle":
      return `Import into ${volume.name}?`;
    case "uploading":
    case "awaiting":
      return `Uploading to ${volume.name}…`;
    case "lost":
      return `Upload to ${volume.name} may have finished`;
    case "uploaded":
      return refused
        ? `Import into ${volume.name} did not start`
        : `Starting import into ${volume.name}…`;
    case "restoring":
      if (state === "done") return `Imported into ${volume.name}`;
      if (state === undefined || state === "running") return `Importing into ${volume.name}…`;
      return `Import into ${volume.name} did not finish`;
  }
};

/** The Backups tab a stored upload is listed on: any server mounting the volume shows it. */
const backupsTabOf = (volume: Volume) => {
  const [server] = serversOf(volume);
  return server === undefined ? null : `${server}'s Backups`;
};

/** Where an upload whose answer was lost can be found, if it was stored. */
const lostNote = (volume: Volume) => {
  const tab = backupsTabOf(volume);
  return tab === null
    ? `The connection dropped. If the upload finished, alloco keeps it ${Retention.UPLOAD_KEPT_HOURS} hours: import it with alloco backup restore, or from Backups once a server mounts ${volume.name}.`
    : `The connection dropped. If the upload finished, it is under ${tab} as Uploaded: import it from there.`;
};

function ImportFooter({
  phase,
  ready,
  refused,
  onImport,
  onRetry,
  onCancel,
  onClose,
}: {
  readonly phase: Phase;
  readonly ready: boolean;
  /** Whether alloco refused to restore the stored upload, which can then be tried again. */
  readonly refused: boolean;
  readonly onImport: () => void;
  readonly onRetry: () => void;
  readonly onCancel: () => void;
  readonly onClose: () => void;
}) {
  if (phase.kind === "restoring" || phase.kind === "lost") {
    return <Button onClick={onClose}>Close</Button>;
  }
  if (phase.kind === "uploaded") {
    return refused ? (
      <>
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
        <Button variant="destructive" onClick={onRetry}>
          Try again
        </Button>
      </>
    ) : (
      <Button variant="outline" disabled aria-busy>
        <Spinner />
        Starting…
      </Button>
    );
  }
  const busy = phase.kind !== "idle";
  return (
    <>
      <Button
        variant="ghost"
        disabled={phase.kind === "awaiting"}
        onClick={phase.kind === "uploading" ? onCancel : onClose}
      >
        Cancel
      </Button>
      <Button
        variant="destructive"
        disabled={!ready || busy}
        aria-busy={busy || undefined}
        onClick={onImport}
      >
        {busy ? <Spinner /> : null}
        Replace and import
      </Button>
    </>
  );
}

/** A lost answer: the request broke off without a response, so it may still have been stored. */
const isLost = (error: unknown) => error instanceof ProblemError && error.status === 0;

/**
 * Uploads `file` into `volume`'s backups, announcing each quarter sent, then restores from it.
 * `cancel` aborts only while bytes are still going out.
 */
const useArchiveImport = (volume: Volume) => {
  const upload = useUploadArchive();
  const restore = useRestoreBackup("Import started");
  const recheck = useRecheckUpload();
  const sending = useRef<AbortController | null>(null);
  const [sent, setSent] = useState(0);
  const [phase, setPhase] = useState<Phase>(IDLE);
  const restoreFrom = (backup: Backup, startAgain: boolean) => {
    setPhase({ kind: "uploaded", backup });
    announce("Upload stored. Starting the import");
    restore.mutate(
      { backup: backup.id, keepStopped: !startAgain },
      {
        onSuccess: ({ operationId }) => {
          setPhase({ kind: "restoring", operationId });
          announce(`Importing into ${volume.name}`);
          operationEnd(operationId).then(
            (operation) =>
              announce(
                operation?.state === "done"
                  ? `Imported into ${volume.name}`
                  : `Import into ${volume.name} did not finish`,
              ),
            () => undefined,
          );
        },
        onError: () => announce(`Import into ${volume.name} did not start`),
      },
    );
  };
  const start = (file: File, startAgain: boolean) => {
    const controller = new AbortController();
    sending.current = controller;
    let quarter = 0;
    setSent(0);
    setPhase({ kind: "uploading" });
    upload.mutate(
      {
        volume: volume.id,
        file,
        signal: controller.signal,
        onProgress: (bytes) => {
          setSent(bytes);
          const reached = Math.floor(percentOf(bytes, file.size) / 25);
          if (reached > quarter && reached < 4) announce(`Uploaded ${reached * 25}%`);
          quarter = Math.max(quarter, reached);
        },
        onSent: () => {
          setSent(file.size);
          setPhase((now) => (now.kind === "uploading" ? { kind: "awaiting" } : now));
        },
      },
      {
        onSuccess: (backup) => {
          sending.current = null;
          restoreFrom(backup, startAgain);
        },
        onError: (error) => {
          sending.current = null;
          if (controller.signal.aborted) {
            setPhase(IDLE);
            setSent(0);
            upload.reset();
            announce("Upload cancelled");
          } else if (isLost(error)) {
            setPhase({ kind: "lost" });
            recheck();
          } else setPhase(IDLE);
        },
      },
    );
  };
  const cancel = () => sending.current?.abort();
  const reset = () => {
    upload.reset();
    restore.reset();
  };
  return { upload, restore, sent, phase, start, restoreFrom, cancel, reset, recheck };
};

/** Where a stored upload whose import was refused stays, to try again or import later. */
function KeptUpload({ volume, backup }: { readonly volume: Volume; readonly backup: Backup }) {
  const tab = backupsTabOf(volume);
  const expires =
    backup.expiresAt === null ? (
      "."
    ) : (
      <span className="whitespace-nowrap">
        (expires <Time at={backup.expiresAt} />
        ).
      </span>
    );
  return (
    <p className="text-xs wrap-anywhere text-muted-foreground">
      {tab === null ? "alloco keeps the archive" : `The archive stays under ${tab} as Uploaded`}
      {backup.expiresAt === null ? null : " "}
      {expires}{" "}
      {tab === null
        ? `Fix the problem, then try again, or import it later with alloco backup restore ${backup.id} or once a server mounts ${volume.name}.`
        : "Fix the problem, then try again."}
    </p>
  );
}

/** Where a started import is: bytes going out, waiting on alloco, or starting its restore. */
function ImportProgress({
  volume,
  phase,
  file,
  sent,
  refused,
}: {
  readonly volume: Volume;
  readonly phase: Phase;
  readonly file: File | null;
  readonly sent: number;
  readonly refused: boolean;
}) {
  const sending = (phase.kind === "uploading" || phase.kind === "awaiting") && file !== null;
  return (
    <>
      {sending ? <UploadProgress file={file} sent={sent} /> : null}
      {phase.kind === "awaiting" ? (
        <p role="status" className="text-xs text-muted-foreground">
          Upload complete. alloco is storing the archive; it can no longer be cancelled.
        </p>
      ) : null}
      {phase.kind === "lost" ? (
        <Alert variant="warning" role="status">
          <AlertDescription className="wrap-anywhere">{lostNote(volume)}</AlertDescription>
        </Alert>
      ) : null}
      {phase.kind === "uploaded" && !refused ? (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner />
          Upload stored. Starting the import…
        </p>
      ) : null}
    </>
  );
}

function ImportDialog({
  volume,
  onClose,
}: {
  readonly volume: Volume;
  readonly onClose: () => void;
}) {
  const { upload, restore, sent, phase, start, restoreFrom, cancel, reset, recheck } =
    useArchiveImport(volume);
  const close = () => {
    if (phase.kind === "lost") recheck();
    onClose();
  };
  const [file, setFile] = useState<File | null>(null);
  const [startAgain, setStartAgain] = useState(true);
  const restoring = phase.kind === "restoring" ? phase : undefined;
  const uploaded = phase.kind === "uploaded" ? phase.backup : undefined;
  const state = useQuery({
    ...operationQuery(restoring?.operationId ?? ""),
    enabled: restoring !== undefined,
  }).data?.operation.state;
  const refusal = refusalOf(volume, file);
  const editable = phase.kind === "idle";
  const refused = uploaded !== undefined && restore.isError;
  const edit = (change: () => void) => {
    change();
    if (editable) reset();
  };
  return (
    <Dialog
      open
      onClose={close}
      dismissible={editable || refused || restoring !== undefined || phase.kind === "lost"}
      title={importTitle(volume, phase, refused, state)}
      description={restoring === undefined ? consequenceOf(volume) : undefined}
      footer={
        <ImportFooter
          phase={phase}
          ready={file !== null && refusal === null}
          refused={refused}
          onImport={() => {
            if (file !== null && refusal === null) start(file, startAgain);
          }}
          onRetry={() => {
            if (uploaded !== undefined) restoreFrom(uploaded, startAgain);
          }}
          onCancel={cancel}
          onClose={close}
        />
      }
    >
      {restoring !== undefined ? (
        <OperationDetail operation={restoring.operationId} />
      ) : (
        <div className="flex flex-col gap-4 text-sm">
          {/* Problems lead, so a phone with its keyboard up still sees them without scrolling. */}
          {refused && uploaded !== undefined ? (
            <>
              <ProblemBanner error={restore.error} />
              <KeptUpload volume={volume} backup={uploaded} />
            </>
          ) : null}
          {editable ? <ProblemBanner error={upload.error} /> : null}
          <ArchivePicker
            file={file}
            disabled={!editable}
            onPick={(picked) => edit(() => setFile(picked))}
          />
          {refusal === null ? null : (
            <p role="alert" className="text-xs wrap-anywhere text-destructive-foreground">
              {refusal}
            </p>
          )}
          <ImportOptions
            volume={volume}
            startAgain={startAgain}
            disabled={!editable && !refused}
            onStartAgain={(checked) => edit(() => setStartAgain(checked))}
          />
          <p className="text-xs text-muted-foreground">
            The archive's files must fit within the volume's {Bytes.format(volume.capBytes)} disk
            limit.
          </p>
          <ImportProgress volume={volume} phase={phase} file={file} sent={sent} refused={refused} />
        </div>
      )}
    </Dialog>
  );
}

/** Where an export stands: being made (by an operation, or stored as a running row), or its row. */
type ExportState =
  | { readonly phase: "starting" }
  | { readonly phase: "running"; readonly operation: string | null }
  | { readonly phase: "ready"; readonly backup: Backup }
  | { readonly phase: "failed"; readonly operation: string | null; readonly error: unknown };

const exportTitle = (volume: Volume, state: ExportState) => {
  if (state.phase === "ready") return `Exported ${volume.name}`;
  if (state.phase === "failed") return `Export of ${volume.name} did not finish`;
  return `Exporting ${volume.name}…`;
};

const exportDescription = (volume: Volume, state: ExportState) => {
  if (state.phase === "failed") return undefined;
  if (state.phase === "ready") {
    return `The archive of ${volume.name} is ready to download. Managed files are left out.`;
  }
  return `alloco archives ${volume.name} on the node, then offers it as a download. You can close this; the export keeps running.`;
};

function ExportDialog({
  volume,
  state,
  onExport,
  onClose,
}: {
  readonly volume: Volume;
  readonly state: ExportState;
  readonly onExport: () => void;
  readonly onClose: () => void;
}) {
  const settled = state.phase === "ready" || state.phase === "failed";
  return (
    <Dialog
      open
      onClose={onClose}
      title={exportTitle(volume, state)}
      description={exportDescription(volume, state)}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          {settled ? (
            <Button variant={state.phase === "ready" ? "outline" : "default"} onClick={onExport}>
              Export again
            </Button>
          ) : null}
          {state.phase === "ready" ? (
            <Button
              variant="default"
              nativeButton={false}
              // A link streams to disk; a fetched Blob would hold the whole archive in memory.
              render={<a href={backupArchiveHref(state.backup.id)} download />}
            >
              <Icon name="download" />
              Download archive
            </Button>
          ) : null}
        </>
      }
    >
      {state.phase === "ready" ? (
        <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm">
          <dt className="text-muted-foreground">Size</dt>
          <dd>{state.backup.sizeBytes === null ? "–" : Bytes.format(state.backup.sizeBytes)}</dd>
          <dt className="text-muted-foreground">Expires</dt>
          <dd>{state.backup.expiresAt === null ? "–" : <Time at={state.backup.expiresAt} />}</dd>
        </dl>
      ) : state.phase === "failed" ? (
        <div className="flex flex-col gap-3">
          <ProblemBanner error={state.error} />
          {state.operation === null ? null : <OperationDetail operation={state.operation} />}
        </div>
      ) : state.phase === "running" && state.operation !== null ? (
        <OperationDetail operation={state.operation} />
      ) : (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner />
          Archiving…
        </p>
      )}
    </Dialog>
  );
}

/** A kept export worth offering: being made, or downloadable until it expires. */
const offered = (backup: Backup, volume: Volume, now: number) =>
  backup.kind === "export" &&
  backup.volume.id === volume.id &&
  (backup.state === "running" || backup.state === "done") &&
  (backup.expiresAt === null || Date.parse(backup.expiresAt) > now);

/**
 * The volume's newest export worth offering. A failed one is left out, so it never hides an earlier
 * download or blocks a new export.
 */
const keptExportOf = (backups: ReadonlyArray<Backup> | undefined, volume: Volume, now: number) =>
  backups
    ?.filter((backup) => offered(backup, volume, now))
    .toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .at(-1);

const exportStateOf = (
  started: { readonly operationId: string; readonly backupId: string } | undefined,
  operationState: string | undefined,
  kept: Backup | undefined,
  listed: boolean,
  gone: boolean,
  pending: boolean,
  error: unknown,
): ExportState | null => {
  if (pending) return { phase: "starting" };
  if (error !== null) return { phase: "failed", operation: null, error };
  // Until its archive is stored, the export started here is only its operation, newer than any
  // kept one; once that archive is gone again, the export is over whatever its operation says.
  if (started !== undefined && !gone && !listed) {
    if (operationState === undefined || operationState === "running" || operationState === "done") {
      return { phase: "running", operation: started.operationId };
    }
    return { phase: "failed", operation: started.operationId, error: null };
  }
  if (kept === undefined) return null;
  if (kept.state === "done") return { phase: "ready", backup: kept };
  return {
    phase: "running",
    operation: started?.backupId === kept.id ? started.operationId : null,
  };
};

/**
 * Follows the volume's export: the one started here, or the newest one the node keeps, so a
 * finished export is still offered for download after navigating away.
 */
const useVolumeExport = (volume: Volume, allowed: boolean) => {
  const exporter = useExportVolume();
  const now = useNow();
  const list = useQuery({ ...backupsQuery(volume.projectId), enabled: allowed });
  const kept = keptExportOf(list.data?.backups, volume, now);
  const started = exporter.data;
  const operation = useQuery({
    ...operationQuery(started?.operationId ?? ""),
    enabled: started !== undefined,
  }).data?.operation;
  const own =
    started === undefined
      ? undefined
      : list.data?.backups.find((backup) => backup.id === started.backupId);
  // The export started here is over once its row is known and no longer offered (expired or
  // failed), or once a list read after its operation succeeded no longer has the row (swept).
  const gone =
    started !== undefined &&
    (own !== undefined
      ? !offered(own, volume, now)
      : operation?.state === "done" &&
        operation.finishedAt !== null &&
        list.dataUpdatedAt >= Date.parse(operation.finishedAt));
  const state = exportStateOf(
    started,
    operation?.state,
    kept,
    own !== undefined,
    gone,
    exporter.isPending,
    exporter.error,
  );
  const [open, setOpen] = useState(false);
  const running = state?.phase === "starting" || state?.phase === "running";
  const start = () => {
    setOpen(true);
    exporter.mutate(volume.id, {
      onSuccess: ({ operationId }) => {
        toast("info", `Preparing export of ${volume.name}…`);
        awaitOperation(operationId).then(
          () => toast("success", "Export ready"),
          () => undefined,
        );
      },
    });
  };
  const close = () => {
    setOpen(false);
    if (!running) exporter.reset();
  };
  const label = running
    ? "Exporting…"
    : state?.phase === "ready"
      ? "Download export…"
      : "Export archive";
  return {
    running,
    label,
    select: () => (state === null ? start() : setOpen(true)),
    dialog:
      open && state !== null ? (
        <ExportDialog volume={volume} state={state} onExport={start} onClose={close} />
      ) : null,
  };
};

/** The volume menu's export and import entries, and the dialogs they open. */
export const useVolumeTransfers = (volume: Volume) => {
  const exportGate = useCapability({
    action: "backup.create",
    targets: { scope: `project:${volume.projectId}` },
  });
  const exported = useVolumeExport(volume, exportGate.allowed);
  const unused = !holdsData(volume);
  // alloco refuses to restore into a fresh volume nobody owns: its files would have no owner.
  const ownerless = unused && volume.ownerUid === null;
  const importGate = useCapability({ action: "volume.restore", targets: { volume: volume.id } });
  const [importing, setImporting] = useState(false);
  const entries: ReadonlyArray<MenuEntry> = [
    {
      key: "export",
      label: exported.label,
      icon: "download",
      group: "backup",
      disabled: !exportGate.allowed || unused,
      reason: unused
        ? "No server has used this volume yet, so it holds nothing."
        : exportGate.reason,
      onSelect: exported.select,
    },
    {
      key: "import",
      label: "Import archive…",
      icon: "upload",
      group: "backup",
      disabled: !importGate.allowed || ownerless,
      reason: ownerless
        ? "This volume has no owner yet. Mount it on a server first, so its files have one."
        : importGate.reason,
      onSelect: () => setImporting(true),
    },
  ];
  const dialog = (
    <>
      {exported.dialog}
      {importing ? <ImportDialog volume={volume} onClose={() => setImporting(false)} /> : null}
    </>
  );
  return { entries, exporting: exported.running, dialog };
};
