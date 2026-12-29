import * as BeforeCalls from "@alloco/core/fibers/BeforeCalls.ts";
import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as LiveHost from "./LiveHost.ts";

export type Options = LiveHost.Options;

/** Refuses to run any of these inside a write transaction, except the cache's own bookkeeping. */
export const fence = <Methods extends object>(methods: Methods) =>
  BeforeCalls.wrap(methods, (method) =>
    method === "invalidateDiskUsageCache"
      ? Effect.void
      : TxScope.assertOutsideWriteTx(`Host.${method}`),
  );

const make = (options?: Options) => Effect.map(LiveHost.make(options), fence);

export class Host extends Context.Service<Host>()("alloco/host/Host", { make }) {}
export type HostShape = Host["Service"];

export const layer = (options?: Options) =>
  Layer.effect(Host, make(options)).pipe(Layer.provide(BunServices.layer));
