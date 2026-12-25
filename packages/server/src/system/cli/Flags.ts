import { EngineDir, SocketPath } from "@alloco/runtime/engine/EngineSettings.ts";
import { Argument, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Str from "effect/String";

import { DEFAULT_NAME } from "../InstallSettings.ts";

export const valued = (name: string, metavar: string, description: string) =>
  Flag.String(name).pipe(
    Flag.filter(Str.isNonEmpty, () => `--${name} requires a non-empty value`),
    Flag.withDescription(description),
    Flag.withMetavar(metavar),
  );

export const dataDir = valued("data-dir", "DIR", "Node data directory (or ALLOCO_DATA_DIR)").pipe(
  Flag.withFallbackConfig(Config.NonEmptyString("ALLOCO_DATA_DIR")),
);

const ownName = Config.NonEmptyString("ALLOCO_CONTAINER").pipe(Config.withDefault(DEFAULT_NAME));

/** `alloco-node` sets the name its installation was given. */
export const node = valued(
  "container",
  "NAME",
  `Running node container name (or ALLOCO_CONTAINER; default: ${DEFAULT_NAME})`,
).pipe(Flag.withFallbackConfig(ownName));

export const container = Argument.String("container").pipe(
  Argument.withDescription(
    `One of alloco's own containers (or ALLOCO_CONTAINER; default: ${DEFAULT_NAME})`,
  ),
  Argument.withFallbackConfig(ownName),
);

export const engineDir = valued(
  "engine-dir",
  "DIR",
  "Engine directory (or ALLOCO_ENGINE_DIR; default: /srv/alloco/engine)",
).pipe(Flag.withFallbackConfig(EngineDir));

export const socket = valued(
  "socket",
  "PATH",
  "containerd's socket (or ALLOCO_CONTAINERD_SOCKET; default: /run/containerd/containerd.sock)",
).pipe(Flag.withFallbackConfig(SocketPath));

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
