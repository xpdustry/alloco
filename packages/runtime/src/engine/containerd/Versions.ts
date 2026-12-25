import * as Effect from "effect/Effect";

import { EngineError } from "../EngineErrors.ts";
import { Version } from "./ContainerdMessages.ts";
import type * as Grpc from "./Grpc.ts";

const OLDEST_MAJOR = 2;

export const read = (connection: Grpc.Connection) =>
  Effect.map(
    connection.call(Version.Version, {}, { operation: "version" }),
    (answer) => answer.version,
  );

export const requireSupported = Effect.fnUntraced(function* (found: string) {
  const major = Number(/^v?(?<major>\d+)\./u.exec(found)?.groups?.["major"]);
  if (major >= OLDEST_MAJOR) return;
  return yield* EngineError.make({
    operation: "version",
    detail: `containerd ${found} is too old. alloco needs ${OLDEST_MAJOR}.0 or newer.`,
  });
});
