import * as AddressPool from "@alloco/server/catalog/AddressPool.ts";
import * as GatewayPorts from "@alloco/server/domains/GatewayPorts.ts";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const POOL_STRIDE = 8;
const QUOTA_PROJECTS = 10_000;
const leased = new Set<number>();

interface Shape {
  readonly addressPool: AddressPool.Pool;
  readonly gatewayPorts: GatewayPorts.GatewayPorts;
  readonly panelPort: number;
  readonly firstQuotaProject: number;
}

export class LabPlace extends Context.Service<LabPlace, Shape>()("alloco/labs/LabPlace") {}

const make = Effect.gen(function* () {
  const worker = yield* Config.Int("VITEST_POOL_ID").pipe(Config.withDefault(1));
  const base = AddressPool.DEFAULT.b + (worker - 1) * POOL_STRIDE;
  const b = yield* Effect.acquireRelease(
    Effect.suspend(() => {
      const free = Arr.findFirst(Arr.range(base, base + POOL_STRIDE - 1), (at) => !leased.has(at));
      if (free._tag === "None") {
        return Effect.die(`more than ${POOL_STRIDE} labs in worker ${worker}`);
      }
      leased.add(free.value);
      return Effect.succeed(free.value);
    }),
    (at) =>
      Effect.sync(() => {
        leased.delete(at);
      }),
  );
  // Below the kernel's ephemeral ports, so no outgoing connection takes one first.
  return LabPlace.of({
    addressPool: { a: AddressPool.DEFAULT.a, b },
    gatewayPorts: GatewayPorts.GatewayPorts.make({ httpPort: 20_000 + b, httpsPort: 21_000 + b }),
    panelPort: 22_000 + b,
    firstQuotaProject: b * QUOTA_PROJECTS,
  });
});

export const layer = Layer.effect(LabPlace, make);
