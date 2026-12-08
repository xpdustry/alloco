import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { MiB } from "./BoundedBody.ts";
import * as CaddyContainer from "./CaddyContainer.ts";

const read = (env: Readonly<Record<string, string>>) =>
  CaddyContainer.resourcesConfig.pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

const OPTIONS: CaddyContainer.Options = {
  image: "alloco/gateway@sha256:1111",
  adminSocket: "/run/alloco/gateway/admin.sock",
  logDir: "/var/log/alloco/gateway",
};

describe("gateway/CaddyContainer", () => {
  it.effect("caps the gateway at 2 CPUs and 1 GiB unless the node says otherwise", () =>
    Effect.gen(function* () {
      const unset = yield* read({});
      assert.deepStrictEqual(unset, { cpuMillis: 2000, memoryBytes: 1024 * MiB });
      const raised = yield* read({
        ALLOCO_GATEWAY_CPU_MILLIS: "4000",
        ALLOCO_GATEWAY_MEMORY_MIB: "3072",
      });
      assert.deepStrictEqual(raised, { cpuMillis: 4000, memoryBytes: 3072 * MiB });
      assert.deepStrictEqual(CaddyContainer.specOf("ins_test", OPTIONS).resources, {
        cpuMillis: 2000,
        memoryBytes: 1024 * MiB,
      });
      const sized = CaddyContainer.specOf("ins_test", {
        ...OPTIONS,
        resources: { cpuMillis: 500, memoryBytes: 256 * MiB },
      });
      assert.deepStrictEqual(sized.resources, { cpuMillis: 500, memoryBytes: 256 * MiB });
    }),
  );

  it.effect("refuses to boot with limits Caddy cannot run in", () =>
    Effect.gen(function* () {
      for (const [name, value] of [
        ["ALLOCO_GATEWAY_CPU_MILLIS", "0"],
        ["ALLOCO_GATEWAY_CPU_MILLIS", "1.5"],
        ["ALLOCO_GATEWAY_MEMORY_MIB", "64"],
        ["ALLOCO_GATEWAY_MEMORY_MIB", "lots"],
      ] as const) {
        const refused = yield* Effect.flip(read({ [name]: value }));
        assert.strictEqual(refused._tag, "ConfigError", `${name}=${value}`);
      }
    }),
  );
});
