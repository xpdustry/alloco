import { CurrentPrincipal, type Principal } from "@alloco/contract";
import * as Effect from "effect/Effect";

export const asCaller = <A, E, R>(call: (principal: Principal) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(CurrentPrincipal, call);
