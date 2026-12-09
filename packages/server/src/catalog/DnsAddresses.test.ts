import { assert, describe, it } from "@effect/vitest";

import * as DnsAddresses from "./DnsAddresses.ts";

describe("catalog/DnsAddresses", () => {
  it("takes a globally routable unicast address, in its canonical spelling", () => {
    const taken = [
      ["1.1.1.1", "1.1.1.1"],
      ["198.41.0.4", "198.41.0.4"],
      ["172.15.255.255", "172.15.255.255"],
      ["172.32.0.1", "172.32.0.1"],
      ["100.63.255.255", "100.63.255.255"],
      ["100.128.0.1", "100.128.0.1"],
      ["223.255.255.254", "223.255.255.254"],
      ["2001:4860:4860::8888", "2001:4860:4860::8888"],
      ["2001:0503:BA3E:0000:0000:0000:0002:0030", "2001:503:ba3e::2:30"],
      ["2620:fe::fe", "2620:fe::fe"],
      // An IPv4 address in IPv6 dress is the IPv4 address.
      ["::ffff:8.8.8.8", "8.8.8.8"],
      ["::FFFF:808:808", "8.8.8.8"],
      // NAT64 and 6to4 reach the IPv4 address they embed.
      ["64:ff9b::8.8.8.8", "64:ff9b::808:808"],
      ["2002:808:808::1", "2002:808:808::1"],
    ] as const;
    for (const [address, canonical] of taken) {
      assert.strictEqual(DnsAddresses.publicAddress(address), canonical, address);
    }
  });

  it("refuses every address inside the node, its networks, or a reserved range", () => {
    const refused = [
      // This host, however it is spelled.
      "0.0.0.0",
      "0.1.2.3",
      "127.0.0.1",
      "127.0.0.53",
      "127.255.255.254",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::127.0.0.1",
      // Private, shared and link-local networks: RFC 1918, CGNAT, the Docker bridges, cloud metadata.
      "10.0.0.1",
      "172.16.0.1",
      "172.17.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "100.64.0.1",
      "100.127.255.255",
      "169.254.169.254",
      "::ffff:10.0.0.1",
      "::ffff:a9fe:a9fe",
      "::10.0.0.1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "fe80::1%eth0",
      "fec0::1",
      // Private IPv4 behind a translation prefix.
      "64:ff9b::10.0.0.1",
      "64:ff9b::7f00:1",
      "64:ff9b::a9fe:a9fe",
      "64:ff9b:1::10.0.0.1",
      "2002:a00:1::1",
      "2002:7f00:1::1",
      "2002:c0a8:101::1",
      "2002:ac10:1::",
      // Multicast, broadcast and reserved.
      "224.0.0.251",
      "239.255.255.250",
      "240.0.0.1",
      "255.255.255.255",
      "ff02::fb",
      "ff0e::1",
      // Documentation, benchmarking and protocol assignments.
      "192.0.0.8",
      "192.0.2.53",
      "198.51.100.1",
      "203.0.113.7",
      "198.18.0.1",
      "198.19.255.255",
      "192.88.99.1",
      "2001:db8::53",
      "3fff::1",
      "2001::1",
      "2001:2::1",
      "2001:10::1",
      "100::1",
      "5f00::1",
      // Not an address at all.
      "",
      "ns1.example.com",
      "1.2.3",
      "010.1.1.1",
      "1.1.1.1:53",
      "[2001:4860:4860::8888]",
    ];
    for (const address of refused) {
      assert.isUndefined(DnsAddresses.publicAddress(address), address);
    }
  });

  it("takes any resolver a node admin could mean, and names what is wrong with the rest", () => {
    for (const address of [
      "1.1.1.1",
      "2620:fe::fe",
      "10.0.0.53",
      "127.0.0.1",
      "192.168.1.1",
      "fd00::53",
      "::1",
    ]) {
      assert.isUndefined(DnsAddresses.resolverProblem(address), address);
    }
    const problems = [
      ["dns.example", "is not an IP address"],
      ["1.1.1.1:53", "is not an IP address"],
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
      assert.strictEqual(DnsAddresses.resolverProblem(address), problem, address);
    }
  });
});
