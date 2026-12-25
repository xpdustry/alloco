import * as Config from "effect/Config";

import { DEFAULT_SOCKET } from "./containerd/Grpc.ts";

export const SocketPath = Config.NonEmptyString("ALLOCO_CONTAINERD_SOCKET").pipe(
  Config.withDefault(DEFAULT_SOCKET),
);

export const EngineDir = Config.NonEmptyString("ALLOCO_ENGINE_DIR").pipe(
  Config.withDefault("/srv/alloco/engine"),
);

export const Settings = Config.all({
  engineDir: EngineDir,
  stateDir: Config.NonEmptyString("ALLOCO_STATE_DIR").pipe(Config.withDefault("/run/alloco")),
  initPath: Config.NonEmptyString("ALLOCO_INIT").pipe(Config.withDefault("/usr/bin/catatonit")),
  socketPath: SocketPath,
});
