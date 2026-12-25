import { describe, expect, it } from "vitest";

import * as DnsResolvers from "./DnsResolvers.ts";

describe("DNS resolvers", () => {
  it("takes any resolver a node admin could mean, and names what is wrong with the rest", () => {
    for (const address of [
      "1.1.1.1",
      "2620:fe::fe",
      "10.0.0.53",
      "127.0.0.1",
      "192.168.1.1",
      "fd00::53",
      "::1",
      "fe80::1%eth0",
    ]) {
      expect(DnsResolvers.problem(address), address).toBeUndefined();
    }
    const problems = [
      ["dns.example", "is not an IP address"],
      ["1.1.1.1:53", "is not an IP address"],
      ["::1%bad value", "is not an IP address"],
      ["0.0.0.0", "is the unspecified address"],
      ["::", "is the unspecified address"],
      ["::ffff:0.0.0.0", "is the unspecified address"],
      ["224.0.0.251", "is a multicast address"],
      ["ff02::fb", "is a multicast address"],
      ["::ffff:239.1.2.3", "is a multicast address"],
      ["255.255.255.255", "is the broadcast address"],
      ["::ffff:255.255.255.255", "is the broadcast address"],
    ] as const;
    for (const [address, problem] of problems) {
      expect(DnsResolvers.problem(address), address).toBe(problem);
    }
  });
});
