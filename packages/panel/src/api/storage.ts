import { queryOptions } from "@tanstack/react-query";

import { api, read, send, useAction, type Schemas } from "./client.ts";
import { keys, roots } from "./keys.ts";
import type { Based, SeenRevision } from "./seen.ts";

export const volumesQuery = (project: string) =>
  queryOptions({
    queryKey: keys.volumes(project),
    queryFn: ({ signal }) =>
      read(
        api.GET("/v1/projects/{projectId}/volumes", {
          params: { path: { projectId: project } },
          signal,
        }),
      ),
  });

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

export const useIncludeManagedFiles = () =>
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
    { inline: true, success: "Backup settings saved", invalidates: () => [roots.volumes] },
  );

export const policiesQuery = (org: string) =>
  queryOptions({
    queryKey: keys.policies(org),
    queryFn: ({ signal }) =>
      read(
        api.GET("/v1/orgs/{orgId}/backup-policies", { params: { path: { orgId: org } }, signal }),
      ),
  });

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
  queryOptions({
    queryKey: keys.backups(project),
    queryFn: ({ signal }) =>
      read(
        api.GET("/v1/projects/{projectId}/backups", {
          params: { path: { projectId: project } },
          signal,
        }),
      ),
  });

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

export const useRestoreBackup = () =>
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
      success: "Restore started",
      invalidates: () => [roots.backups, roots.operations, roots.units],
    },
  );

export const backupArchiveHref = (backup: string) =>
  `/v1/backups/${encodeURIComponent(backup)}/archive`;

export const useDeleteBackup = () =>
  useAction(
    (backup: string) =>
      send(
        api.DELETE("/v1/backups/{backupId}", {
          params: { path: { backupId: backup } },
        }),
      ),
    { success: "Backup deleted", invalidates: () => [roots.backups] },
  );

export const managedFilesQuery = (unit: string) =>
  queryOptions({
    queryKey: keys.managedFiles(unit),
    queryFn: ({ signal }) =>
      read(
        api.GET("/v1/units/{unitId}/managed-files", { params: { path: { unitId: unit } }, signal }),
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

export const useDeleteManagedFile = (unit: string) =>
  useAction(
    ({ fileId, revision }: { readonly fileId: string; readonly revision: SeenRevision }) =>
      send(
        api.DELETE("/v1/units/{unitId}/managed-files/{fileId}", {
          params: { path: { unitId: unit, fileId }, query: { revision: String(revision) } },
        }),
      ),
    { success: "Managed file removed", invalidates: () => [keys.managedFiles(unit), roots.units] },
  );

export const keyPatchesQuery = (unit: string) =>
  queryOptions({
    queryKey: keys.keyPatches(unit),
    queryFn: ({ signal }) =>
      read(
        api.GET("/v1/units/{unitId}/key-patches", { params: { path: { unitId: unit } }, signal }),
      ),
  });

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
