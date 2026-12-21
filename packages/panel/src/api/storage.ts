import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { api, read, readQuery, send, useAction, type Schemas } from "./client.ts";
import { keys, roots } from "./keys.ts";
import { ProblemError } from "./problem.ts";
import type { Based, SeenRevision } from "./seen.ts";
import { isViewing, REFUSAL } from "./viewing.ts";

export const volumesQuery = (project: string) =>
  readQuery(keys.volumes(project), (signal) =>
    api.GET("/v1/projects/{projectId}/volumes", {
      params: { path: { projectId: project } },
      signal,
    }),
  );

/**
 * Whether the caller reads every volume `unit` mounts: the node lists a project's volumes to whoever
 * reads the project, or the settings of every server that uses each. `false` while it loads.
 */
export const useReadsMounts = (unit: Schemas["Unit"]) => {
  const listed = useQuery({
    ...volumesQuery(unit.projectId),
    enabled: unit.config !== null,
  }).data?.volumes;
  const mounts = unit.config?.mounts ?? [];
  return (
    listed !== undefined &&
    mounts.every((mount) => listed.some((volume) => volume.id === mount.volumeId))
  );
};

export const volumeUsageQuery = (volume: string) =>
  queryOptions({
    queryKey: keys.volumeUsage(volume),
    queryFn: ({ signal }) =>
      read(
        api.GET("/v1/volumes/{volumeId}/usage", { params: { path: { volumeId: volume } }, signal }),
      ),
    refetchInterval: 60_000,
  });

export const useCreateVolume = (project: string) =>
  useAction(
    (volume: Schemas["VolumeCreate"]) =>
      send(
        api.POST("/v1/projects/{projectId}/volumes", {
          params: { path: { projectId: project } },
          body: volume,
        }),
      ),
    { inline: true, success: "Volume created", invalidates: () => [keys.volumes(project)] },
  );

export const useResizeVolume = () =>
  useAction(
    ({
      volume,
      capBytes,
      revision,
    }: {
      readonly volume: string;
      readonly capBytes: number;
      readonly revision: SeenRevision;
    }) =>
      send(
        api.PATCH("/v1/volumes/{volumeId}/cap", {
          params: { path: { volumeId: volume } },
          body: { capBytes, revision },
        }),
      ),
    {
      inline: true,
      success: "Disk limit saved",
      invalidates: ({ volume }) => [roots.volumes, keys.volumeUsage(volume)],
    },
  );

export const useDeleteVolume = (project: string) =>
  useAction(
    ({ volume, deleteBackups }: { readonly volume: string; readonly deleteBackups: boolean }) =>
      send(
        api.DELETE("/v1/volumes/{volumeId}", {
          params: {
            path: { volumeId: volume },
            query: deleteBackups ? { deleteBackups: "true" } : {},
          },
        }),
      ),
    {
      inline: true,
      success: "Volume deleted",
      invalidates: () => [keys.volumes(project), roots.backups],
    },
  );

export const useSetBackupPolicy = () =>
  useAction(
    ({
      volume,
      policy,
      revision,
    }: {
      readonly volume: string;
      readonly policy: string | null;
      readonly revision: SeenRevision;
    }) =>
      send(
        api.PUT("/v1/volumes/{volumeId}/backup-policy", {
          params: { path: { volumeId: volume } },
          body: { backupPolicyId: policy, revision },
        }),
      ),
    { success: "Backup policy saved", invalidates: () => [roots.volumes] },
  );

export const useIncludeManagedFiles = (feedback: "inline" | "toast") =>
  useAction(
    ({
      volume,
      policy,
      include,
      revision,
    }: {
      readonly volume: string;
      readonly policy: string | null;
      readonly include: boolean;
      readonly revision: SeenRevision;
    }) =>
      send(
        api.PUT("/v1/volumes/{volumeId}/backup-policy", {
          params: { path: { volumeId: volume } },
          body: { backupPolicyId: policy, includeManagedFiles: include, revision },
        }),
      ),
    {
      inline: feedback === "inline",
      detail: true,
      success: "Backup settings saved",
      invalidates: () => [roots.volumes],
    },
  );

export const policiesQuery = (org: string) =>
  readQuery(keys.policies(org), (signal) =>
    api.GET("/v1/orgs/{orgId}/backup-policies", { params: { path: { orgId: org } }, signal }),
  );

export const useCreateBackupPolicy = (org: string) =>
  useAction(
    (policy: Schemas["BackupPolicyCreate"]) =>
      send(
        api.POST("/v1/orgs/{orgId}/backup-policies", {
          params: { path: { orgId: org } },
          body: policy,
        }),
      ),
    { inline: true, success: "Backup policy created", invalidates: () => [keys.policies(org)] },
  );

export const useUpdateBackupPolicy = () =>
  useAction(
    ({
      policy,
      update,
    }: {
      readonly policy: string;
      readonly update: Based<Schemas["BackupPolicyUpdate"]>;
    }) =>
      send(
        api.PATCH("/v1/backup-policies/{policyId}", {
          params: { path: { policyId: policy } },
          body: update,
        }),
      ),
    { inline: true, success: "Backup policy saved", invalidates: () => [roots.policies] },
  );

export const useDeleteBackupPolicy = () =>
  useAction(
    ({ policy, replacement }: { readonly policy: string; readonly replacement: string | null }) =>
      send(
        api.DELETE("/v1/backup-policies/{policyId}", {
          params: {
            path: { policyId: policy },
            query: replacement === null ? {} : { replacement },
          },
        }),
      ),
    {
      inline: true,
      success: "Backup policy deleted",
      invalidates: () => [roots.policies, roots.volumes],
    },
  );

export const backupsQuery = (project: string) =>
  readQuery(keys.backups(project), (signal) =>
    api.GET("/v1/projects/{projectId}/backups", {
      params: { path: { projectId: project } },
      signal,
    }),
  );

export const useBackUpVolume = () =>
  useAction(
    (volume: string) =>
      read(
        api.POST("/v1/volumes/{volumeId}/backups", {
          params: { path: { volumeId: volume } },
        }),
      ),
    { success: "Backup started", invalidates: () => [roots.backups, roots.operations] },
  );

/** Restores a backup; an `uploaded` one is an import, and its toast says so. */
export const useRestoreBackup = (
  started: "Restore started" | "Import started" = "Restore started",
) =>
  useAction(
    ({
      backup,
      keepStopped,
      volume,
    }: {
      readonly backup: string;
      readonly keepStopped: boolean;
      readonly volume?: string | undefined;
    }) =>
      read(
        api.POST("/v1/backups/{backupId}/restore", {
          params: { path: { backupId: backup } },
          body: volume === undefined ? { keepStopped } : { keepStopped, volumeId: volume },
        }),
      ),
    {
      inline: true,
      success: started,
      invalidates: () => [roots.backups, roots.operations, roots.units],
    },
  );

export const backupArchiveHref = (backup: string) =>
  `/v1/backups/${encodeURIComponent(backup)}/archive`;

export const useDeleteBackup = (deleted = "Backup deleted") =>
  useAction(
    (backup: string) =>
      send(
        api.DELETE("/v1/backups/{backupId}", {
          params: { path: { backupId: backup } },
        }),
      ),
    { success: deleted, invalidates: () => [roots.backups] },
  );

export const managedFilesQuery = (unit: string) =>
  readQuery(keys.managedFiles(unit), (signal) =>
    api.GET("/v1/units/{unitId}/managed-files", { params: { path: { unitId: unit } }, signal }),
  );

export const usePreviewManagedFile = (unit: string) =>
  useMutation({
    gcTime: 0,
    meta: { inline: true },
    mutationFn: (content: string) =>
      read(
        api.POST("/v1/units/{unitId}/managed-files/preview", {
          params: { path: { unitId: unit } },
          body: { content },
        }),
      ),
  });

export const useCreateManagedFile = (unit: string) =>
  useAction(
    (file: Schemas["ManagedFileCreate"]) =>
      send(
        api.POST("/v1/units/{unitId}/managed-files", {
          params: { path: { unitId: unit } },
          body: file,
        }),
      ),
    {
      inline: true,
      success: "Managed file added",
      invalidates: () => [keys.managedFiles(unit), roots.units],
    },
  );

export const useUpdateManagedFile = (unit: string) =>
  useAction(
    ({
      fileId,
      update,
    }: {
      readonly fileId: string;
      readonly update: Based<Schemas["ManagedFileUpdate"]>;
    }) =>
      send(
        api.PATCH("/v1/units/{unitId}/managed-files/{fileId}", {
          params: { path: { unitId: unit, fileId } },
          body: update,
        }),
      ),
    {
      inline: true,
      success: "Managed file saved",
      invalidates: () => [keys.managedFiles(unit), roots.units],
    },
  );

export const useDeleteManagedFile = (unit: string, leave: () => void) =>
  useAction(
    ({ fileId, revision }: { readonly fileId: string; readonly revision: SeenRevision }) =>
      send(
        api.DELETE("/v1/units/{unitId}/managed-files/{fileId}", {
          params: { path: { unitId: unit, fileId }, query: { revision: String(revision) } },
        }),
      ),
    {
      landed: leave,
      inline: true,
      success: "Stopped managing the file",
      invalidates: () => [keys.managedFiles(unit), roots.units],
    },
  );

export const keyPatchesQuery = (unit: string) =>
  readQuery(keys.keyPatches(unit), (signal) =>
    api.GET("/v1/units/{unitId}/key-patches", { params: { path: { unitId: unit } }, signal }),
  );

export const useSetKeyPatch = (unit: string) =>
  useAction(
    (
      patch: Omit<Schemas["KeyPatchSet"], "revision"> & { readonly revision: SeenRevision | null },
    ) =>
      send(
        api.PUT("/v1/units/{unitId}/key-patches", {
          params: { path: { unitId: unit } },
          body: patch,
        }),
      ),
    { inline: true, success: "Managed keys saved", invalidates: () => [keys.keyPatches(unit)] },
  );

export const useDeleteKeyPatch = (unit: string) =>
  useAction(
    ({ target, revision }: { readonly target: string; readonly revision: SeenRevision }) =>
      send(
        api.DELETE("/v1/units/{unitId}/key-patches", {
          params: { path: { unitId: unit }, query: { target, revision: String(revision) } },
        }),
      ),
    { success: "Managed keys removed", invalidates: () => [keys.keyPatches(unit)] },
  );

/**
 * Starts an export of `volume`: a copy without managed files, kept on the node for its download
 * and listed among the project's backups once stored.
 */
export const useExportVolume = () =>
  useAction(
    (volume: string) =>
      read(
        api.POST("/v1/volumes/{volumeId}/backups", {
          params: { path: { volumeId: volume }, query: { kind: "export" } },
        }),
      ),
    { inline: true, invalidates: () => [roots.operations, roots.backups] },
  );

interface ArchiveUpload {
  readonly volume: string;
  readonly file: File;
  readonly onProgress: (sent: number) => void;
  /** Called once the whole body is sent: from then on, alloco may keep it whatever happens here. */
  readonly onSent: () => void;
  readonly signal: AbortSignal;
}

const isBackup = (answer: unknown): answer is Schemas["Backup"] =>
  typeof answer === "object" &&
  answer !== null &&
  "id" in answer &&
  typeof answer.id === "string" &&
  "kind" in answer;

/** Sends `file` as one body, since `fetch` reports no upload progress and XHR does. */
const uploadArchive = ({ volume, file, onProgress, onSent, signal }: ArchiveUpload) =>
  new Promise<Schemas["Backup"]>((resolve, reject) => {
    if (isViewing()) {
      reject(new ProblemError(REFUSAL, REFUSAL.status));
      return;
    }
    const request = new XMLHttpRequest();
    request.open("POST", `/v1/volumes/${encodeURIComponent(volume)}/uploads`);
    request.setRequestHeader("content-type", "application/octet-stream");
    request.responseType = "json";
    request.upload.addEventListener("progress", (event) => onProgress(event.loaded));
    request.upload.addEventListener("load", onSent);
    request.addEventListener("load", () => {
      const answer: unknown = request.response;
      if (request.status >= 200 && request.status < 300 && isBackup(answer)) {
        resolve(answer);
      } else {
        const reference = request.getResponseHeader("x-request-id");
        reject(new ProblemError(answer, request.status, reference));
      }
    });
    request.addEventListener("error", () => reject(new ProblemError(undefined, 0)));
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", () => {
      request.abort();
      reject(signal.reason);
    });
    request.send(file);
  });

/** Uploads an archive into `volume`'s backups as `uploaded`, to restore from. */
export const useUploadArchive = () =>
  useAction(uploadArchive, { inline: true, invalidates: () => [roots.backups] });

/**
 * Reloads what an upload whose answer was lost may have left: its stored row, and any operation
 * it started. `useAction` only invalidates on success.
 */
export const useRecheckUpload = () => {
  const client = useQueryClient();
  return () => {
    void client.invalidateQueries({ queryKey: roots.backups });
    void client.invalidateQueries({ queryKey: roots.operations });
  };
};
