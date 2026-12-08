import { Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Str from "effect/String";

export const valued = (name: string, metavar: string, description: string) =>
  Flag.String(name).pipe(
    Flag.filter(Str.isNonEmpty, () => `--${name} requires a non-empty value`),
    Flag.withDescription(description),
    Flag.withMetavar(metavar),
  );

export const dataDir = valued("data-dir", "DIR", "Node data directory (or ALLOCO_DATA_DIR)").pipe(
  Flag.withFallbackConfig(Config.NonEmptyString("ALLOCO_DATA_DIR")),
);

const defaultBackupsDir = Config.NonEmptyString("ALLOCO_SYSTEM_BACKUPS_DIR").pipe(
  Config.orElse(() =>
    Config.NonEmptyString("ALLOCO_BACKUPS_DIR").pipe(
      Config.withDefault("/srv/alloco/backups"),
      Config.map((dir) => `${dir}/system`),
    ),
  ),
);

export const backupsDir = valued(
  "backups-dir",
  "DIR",
  "System backups directory (or ALLOCO_SYSTEM_BACKUPS_DIR; default: <ALLOCO_BACKUPS_DIR>/system)",
).pipe(Flag.withFallbackConfig(defaultBackupsDir));

export const volumesDir = valued(
  "volumes-dir",
  "DIR",
  "Volumes directory (or ALLOCO_VOLUMES_DIR; default: /srv/alloco/volumes)",
).pipe(
  Flag.withFallbackConfig(
    Config.NonEmptyString("ALLOCO_VOLUMES_DIR").pipe(Config.withDefault("/srv/alloco/volumes")),
  ),
);
