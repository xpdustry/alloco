import { CurrentPrincipal, type Ids, type Principal } from "@alloco/contract";
import * as Effect from "effect/Effect";

import type { RunOptions } from "#access/Authorizer.ts";

export const asCaller = <A, E, R>(call: (principal: Principal) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(CurrentPrincipal, call);

export const approved = (headers: {
  readonly "x-alloco-approval"?: Ids.RequestId | undefined;
}): RunOptions => ({
  approval: headers["x-alloco-approval"],
});
