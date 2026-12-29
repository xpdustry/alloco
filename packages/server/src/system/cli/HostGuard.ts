import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { OfflineFailed } from "../SystemErrors.ts";

const NodeContainer = Config.option(Config.NonEmptyString("ALLOCO_NODE_CONTAINER"));

/** Replacing the node ends every process in its container, this command included. */
export const refuseInsideNode = Effect.fn("Init.refuseInsideNode")(function* (
  command: string,
  instead: string = `alloco ${command}`,
) {
  const container = yield* NodeContainer;
  if (Option.isNone(container)) return;
  return yield* OfflineFailed.make({
    detail: `\`alloco ${command}\` would stop the container it runs in. Run it on the host instead: ${instead}`,
  });
});
