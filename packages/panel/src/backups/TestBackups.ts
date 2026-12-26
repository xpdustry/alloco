import { type Backups, Ids, type Runtime } from "@alloco/contract";

import { AT } from "../operations/TestOperations.ts";

export const ORG = Ids.OrgId.make("org_3rjwbb");
export const PROJECT = Ids.ProjectId.make("prj_3rjwbb");
const WORLD = Ids.VolumeId.make("vol_3rjwbb");

export const volumeWith = (rest: Partial<Runtime.Volume> = {}): Runtime.Volume => ({
  id: WORLD,
  projectId: PROJECT,
  name: "world",
  capBytes: 1024 * 1024 * 1024,
  ownerUid: null,
  ownerGid: null,
  shareGroupGid: null,
  backupPolicyId: null,
  backupsSkipped: null,
  includeManagedFiles: false,
  allocation: null,
  mounters: [],
  revision: 2,
  createdAt: AT,
  ...rest,
});

export const backupWith = (rest: Partial<Backups.Backup> = {}): Backups.Backup => ({
  id: Ids.BackupId.make("bak_3rjwbb"),
  projectId: PROJECT,
  policyId: null,
  kind: "manual",
  volume: { id: WORLD, name: "world" },
  destination: { kind: "local" },
  state: "done",
  sizeBytes: 2048,
  sha256: null,
  includesManagedFiles: false,
  saveUnconfirmed: false,
  format: "tar.zst",
  createdAt: AT,
  finishedAt: AT,
  expiresAt: null,
  ...rest,
});

export const policyWith = (rest: Partial<Backups.BackupPolicy> = {}): Backups.BackupPolicy => ({
  id: Ids.BackupPolicyId.make("bpl_3rjwbb"),
  organisationId: ORG,
  name: "nightly",
  tiers: { daily: 7 },
  destination: { kind: "local" },
  revision: 4,
  createdAt: AT,
  ...rest,
});
