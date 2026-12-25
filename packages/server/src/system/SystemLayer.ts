import * as Layer from "effect/Layer";

import * as CaddyContainer from "#domains/CaddyContainer.ts";

import * as LoginThrottle from "./LoginThrottle.ts";
import * as MasterKey from "./MasterKey.ts";
import * as Pairings from "./PairingService.ts";
import * as SystemBackups from "./SystemBackups.ts";
import * as SystemLogs from "./SystemLogs.ts";

export interface Options {
  readonly backups?: SystemBackups.Options | undefined;
  /** Omits the managed gateway container when unset. */
  readonly gateway?: CaddyContainer.Options | undefined;
  readonly logs?: SystemLogs.Options | undefined;
}

/** Merges all `system/` services except `NodeBuild`, which is provided at the base layer. */
export const layer = (options: Options = {}) =>
  Layer.mergeAll(
    SystemBackups.layer(options.backups),
    CaddyContainer.layer(options.gateway),
    MasterKey.layer.pipe(Layer.provideMerge(LoginThrottle.layer())),
    Pairings.layer,
    SystemLogs.layer(options.logs),
  );
