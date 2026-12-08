import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import * as DockerBridges from "./DockerBridges.ts";
import * as Proc from "./Proc.ts";

const ROUTES = [
  "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT",
  "eno1\t00000000\t017100CB\t0003\t0\t0\t100\t00000000\t0\t0\t0",
  "eno1\t007100CB\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0",
  "wg0\t0001A8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0",
  "docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
  "docker_gwbridge\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
  "br-94ee0672c2e1\t000013AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
  "br-3f1c0a9d2b7e\t00012A0A\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0",
  // A bridge that is down carries no route anyone reaches.
  "br-0d1e2f3a4b5c\t000014AC\t00000000\t0000\t0\t0\t0\t0000FFFF\t0\t0\t0",
  "",
].join("\n");

const pad = (text: string) => text.padEnd(32, "0");
const ipv6Route = (destination: string, prefix: string, flags: string, device: string) =>
  `${pad(destination)} ${prefix} ${pad("")} 00 ${pad("")} 00000100 00000001 00000000 ${flags} ${device.padStart(8)}`;

const IPV6_ROUTES = [
  ipv6Route("200141d0000a7ae6", "40", "00000001", "eno1"),
  ipv6Route("fda41a0cf3530000", "40", "00000001", "docker0"),
  ipv6Route("fda41a0cf3530001", "40", "00000001", "br-94ee0672c2e1"),
  ipv6Route("20010db800420000", "50", "00000001", "br-3f1c0a9d2b7e"),
  // Each bridge's own address, link-local prefix and multicast, and a bridge that is down.
  ipv6Route("fda41a0cf35300010000000000000001", "80", "80200001", "br-94ee0672c2e1"),
  ipv6Route("fe80", "40", "00000001", "br-94ee0672c2e1"),
  ipv6Route("ff", "08", "00000001", "docker0"),
  ipv6Route("fda41a0cf3530009", "40", "00000000", "br-0d1e2f3a4b5c"),
  ipv6Route("", "00", "00200200", "lo"),
  "",
].join("\n");

describe("DockerBridges", () => {
  it("takes the IPv6 subnets routed to Docker's bridges, without link-local or multicast", () => {
    assert.deepStrictEqual(DockerBridges.bridgeNetworks(Proc.ipv6Routes(IPV6_ROUTES)), [
      "fda4:1a0c:f353:0000:0000:0000:0000:0000/64",
      "fda4:1a0c:f353:0001:0000:0000:0000:0000/64",
      "2001:0db8:0042:0000:0000:0000:0000:0000/80",
      "fda4:1a0c:f353:0001:0000:0000:0000:0001/128",
    ]);
  });

  it("takes the subnets routed to Docker's bridges, and nothing the LAN or a VPN routes", () => {
    assert.deepStrictEqual(DockerBridges.bridgeNetworks(Proc.ipv4Routes(ROUTES)), [
      "172.17.0.0/16",
      "172.18.0.0/16",
      "172.19.0.0/16",
      "10.42.1.0/24",
    ]);
  });

  it("reads the routes again at each call, and says when it cannot", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "alloco-routes-"));
    try {
      const file = NodePath.join(dir, "route");
      const ipv6File = NodePath.join(dir, "ipv6_route");
      const read = DockerBridges.reader(file, ipv6File);
      assert.isUndefined(read());
      // A host booted with IPv6 off has no IPv6 routes to read.
      NodeFS.writeFileSync(file, ROUTES.split("\n").slice(0, 5).join("\n"));
      assert.deepStrictEqual(read(), ["172.17.0.0/16"]);
      // `docker network create` a moment later: the next check already sees the new bridge.
      NodeFS.writeFileSync(file, ROUTES);
      assert.lengthOf(read() ?? [], 4);
      NodeFS.writeFileSync(ipv6File, IPV6_ROUTES);
      assert.lengthOf(read() ?? [], 8);
      NodeFS.rmSync(ipv6File);
      NodeFS.mkdirSync(ipv6File);
      assert.isUndefined(read(), "IPv6 routes that are there but unreadable wall everything");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
