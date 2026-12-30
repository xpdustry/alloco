/** Canonical operation step tags shared by the server's step handlers and the panel's labels. */

export const UNIT = {
  process: "lifecycle.unit.process",
  resolve: "lifecycle.unit.resolve",
  commitEdit: "lifecycle.unit.commitEdit",
  limits: "lifecycle.unit.limits",
  repin: "lifecycle.unit.repin",
  repinned: "lifecycle.unit.repinned",
  deploy: "lifecycle.unit.deploy",
  hold: "lifecycle.unit.hold",
  watch: "lifecycle.unit.watch",
  delete: "lifecycle.unit.delete",
  restart: "lifecycle.unit.restart",
} as const;

export const DEPLOY_KIND = "unit.deploy";

export const RECIPE = {
  check: "lifecycle.recipe.check",
  stopWriters: "lifecycle.recipe.stopWriters",
  wipe: "lifecycle.recipe.wipe",
  step: "lifecycle.recipe.step",
  restartWriters: "lifecycle.recipe.restartWriters",
} as const;

export const BACKUP = {
  copy: "lifecycle.backup.copy",
  store: "lifecycle.backup.store",
  check: "lifecycle.restore.check",
  stop: "lifecycle.restore.stop",
  replace: "lifecycle.restore.replace",
  start: "lifecycle.restore.start",
} as const;

export const VOLUME = {
  allocate: "storage.volume.allocate",
  seed: "storage.volume.seed",
  handOver: "storage.volume.handOver",
  permissions: "storage.volume.permissions",
} as const;

export const FILES = {
  helper: "storage.files.helper",
  archive: "storage.files.archive",
  upload: "storage.files.upload",
} as const;

export const BUILD = {
  turn: "build.turn",
  prepare: "build.prepare",
  fetch: "build.fetch",
  build: "build.buildkit",
  cleanup: "build.cleanup",
  clearCache: "build.clearCache",
} as const;

type Values<T extends Readonly<Record<string, string>>> = T[keyof T];

export type Tag =
  | Values<typeof UNIT>
  | Values<typeof RECIPE>
  | Values<typeof BACKUP>
  | Values<typeof VOLUME>
  | Values<typeof FILES>
  | Values<typeof BUILD>;
