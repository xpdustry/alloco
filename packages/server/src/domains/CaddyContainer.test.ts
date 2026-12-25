import { MiB } from "@alloco/core/http/BoundedBody.ts";
import { assert, describe, it } from "@effect/vitest";

import * as CaddyContainer from "./CaddyContainer.ts";
import { GatewayPorts } from "./GatewayPorts.ts";

const OPTIONS: CaddyContainer.Options = {
  image: "alloco/gateway@sha256:1111",
  adminSocket: "/run/alloco/gateway/admin.sock",
  logDir: "/var/log/alloco/gateway",
};

describe("domains/CaddyContainer", () => {
  it("caps the gateway at 2 CPUs and 1 GiB unless the node settings say otherwise", () => {
    assert.deepStrictEqual(
      CaddyContainer.resourcesOf({ gatewayCpuMillis: 4000, gatewayMemoryMib: 3072 }),
      { cpuMillis: 4000, memoryBytes: 3072 * MiB },
    );
    assert.deepStrictEqual(CaddyContainer.specOf("ins_test", OPTIONS).resources, {
      cpuMillis: 2000,
      memoryBytes: 1024 * MiB,
    });
    const sized = CaddyContainer.specOf("ins_test", {
      ...OPTIONS,
      resources: { cpuMillis: 500, memoryBytes: 256 * MiB },
    });
    assert.deepStrictEqual(sized.resources, { cpuMillis: 500, memoryBytes: 256 * MiB });
  });

  it("labels a gateway with its ports only when they are not 80 and 443", () => {
    assert.notProperty(CaddyContainer.specOf("ins_test", OPTIONS), "labels");
    const moved = CaddyContainer.specOf("ins_test", {
      ...OPTIONS,
      gatewayPorts: GatewayPorts.make({ httpPort: 8080, httpsPort: 8443 }),
    });
    assert.deepStrictEqual(moved.labels, { "alloco.gateway.ports": "8080/8443" });
  });
});
