import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";

import { Label, type Labels } from "./Labels.ts";
import * as Masking from "./Masking.ts";

type Secrets = ReadonlyArray<Redacted.Redacted<string>>;

interface Shape {
  /**
   * The secrets of a server and its project now, for output of containers that started before one
   * of them changed. The answer reads them again at any time, and is the same array until then.
   */
  readonly of: (unitId: string) => Effect.Effect<() => Secrets>;
}

// oxlint-disable-next-line alloco/service-module-shape -- the implementation reads the store, which only the server package has.
export class KnownSecrets extends Context.Service<KnownSecrets, Shape>()(
  "alloco/engine/KnownSecrets",
) {}

const NONE: Secrets = [];

/** The mask of a container that started with `started`. */
export const maskOf = (known: KnownSecrets["Service"], labels: Labels, started: Secrets) => {
  const { [Label.unit]: unit, [Label.kind]: kind } = labels;
  // Other workers only handle files, which may contain secrets and are not output.
  return unit !== undefined && (kind === "server" || kind === "installer")
    ? Effect.map(known.of(unit), (current) => Masking.make(started, current, labels))
    : Effect.succeed(Masking.make(started, undefined, labels));
};

/** For commands without a store: they only mask what each container started with. */
export const none = KnownSecrets.of({ of: () => Effect.succeed(() => NONE) });

export const layerNone = Layer.succeed(KnownSecrets, none);
