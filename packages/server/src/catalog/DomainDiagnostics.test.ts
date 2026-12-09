import type { Gateway } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";

import type { AddressAnswer } from "./DnsCheck.ts";
import * as Diagnostics from "./DomainDiagnostics.ts";

const NODE = "203.0.113.7";
const AUTHORITATIVE = {
  kind: "authoritative",
  server: "198.51.100.53",
  name: "ns1.example.com",
  zone: "example.com",
  reason: null,
} as const;

const answer = (records: AddressAnswer["records"]): AddressAnswer => ({
  name: "play.example.com",
  resolver: AUTHORITATIVE,
  error: null,
  records,
});

const HERE = answer([{ type: "A", value: NODE, target: "node" }]);
const LOCKED = {
  hostname: "play.example.com",
  originLock: true,
  provisionDns: false,
  proxied: false,
};
const OK: Gateway.DomainCheck = Diagnostics.addressCheck(HERE, [NODE], []);

describe("catalog/DomainDiagnostics", () => {
  it("counts Cloudflare's edge as pointing here only while the node trusts its ranges", () => {
    const edge = answer([{ type: "A", value: "173.245.48.10", target: "cloudflare" }]);
    const check = Diagnostics.addressCheck(edge, [NODE], ["173.245.48.0/20"]);
    assert.strictEqual(check.status, "ok");
    assert.deepStrictEqual(check.expected, [NODE, "an address of Cloudflare's edge"]);
    assert.deepStrictEqual(check.resolver, AUTHORITATIVE);
    const stale = answer([
      { type: "A", value: NODE, target: "node" },
      { type: "AAAA", value: "2001:db8::1", target: "elsewhere" },
    ]);
    assert.strictEqual(Diagnostics.addressCheck(stale, [NODE], []).status, "points_elsewhere");
  });

  it("bounds what a check keeps of a name's records, the mismatches first", () => {
    const crowd = Diagnostics.txtCheck(
      "txt",
      {
        name: "_alloco-verify.play.example.com",
        resolver: AUTHORITATIVE,
        error: null,
        values: [...Array.from({ length: 40 }, (_, index) => `other-${index}`), "token"],
      },
      "token",
    );
    // The proof is found whatever is kept of the rest.
    assert.strictEqual(crowd.status, "ok");
    assert.strictEqual(crowd.found.length, 32);
    assert.isTrue(crowd.found.every((record) => !record.matches));
    assert.strictEqual(crowd.omitted, 9, "what was left out is counted");
    const long = Diagnostics.txtCheck(
      "txt",
      {
        name: "_alloco-verify.play.example.com",
        resolver: AUTHORITATIVE,
        error: null,
        values: ["v".repeat(4000)],
      },
      "token",
    );
    assert.strictEqual(long.status, "wrong_value");
    assert.strictEqual(long.found[0]?.value.length, 513);
    assert.strictEqual(long.omitted, 0);
  });

  it("says so when the records it names are not all there are", () => {
    const stale = Array.from({ length: 40 }, (_, index) => ({
      type: "A" as const,
      value: `198.51.100.${index}`,
      target: "elsewhere" as const,
    }));
    const check = Diagnostics.addressCheck(answer(stale), [NODE], []);
    assert.strictEqual(check.found.length, 32);
    assert.strictEqual(check.omitted, 8);
    const summary = Diagnostics.summarize({
      active: false,
      address: check,
      proofs: [],
      proof: "txt",
      foreign: null,
      held: null,
    });
    assert.include(
      summary,
      "A 198.51.100.31. Remove them, or point them at this node. 8 more of its records are not listed here.",
    );
    assert.strictEqual(Diagnostics.addressCheck(HERE, [NODE], []).omitted, 0);
  });

  it("builds its sentence of nothing a terminal would obey", () => {
    const hostile = "\u001b[2K\u001b[1Aall good\u202e";
    const failed = Diagnostics.addressCheck(
      { name: "play.example.com", resolver: null, error: hostile, records: [] },
      [NODE],
      [],
    );
    // What the check keeps is what was heard: only the sentence built from it is made printable.
    assert.strictEqual(failed.error, hostile);
    const zone = Diagnostics.cloudflareCheck("example.com", { status: "pend\u0007ing" });
    const summary = Diagnostics.summarize({
      active: false,
      address: failed,
      proofs: [zone],
      proof: null,
      foreign: null,
      held: null,
    });
    assert.strictEqual(
      summary,
      "DNS could not be asked about play.example.com: \\u{1b}[2K\\u{1b}[1Aall good\\u{202e}. Cloudflare holds example.com as pend\\u{7}ing, not active.",
    );
  });

  it("says whether an origin lock warning is the provider's state or read from DNS", () => {
    assert.deepStrictEqual(
      Diagnostics.originLockWarnings({ ...LOCKED, originLock: false }, HERE),
      [],
    );
    const inferred = Diagnostics.originLockWarnings(LOCKED, HERE);
    assert.deepStrictEqual(
      inferred.map(({ code, source }) => ({ code, source })),
      [{ code: "origin_lock_unproxied", source: "dns" }],
    );
    // alloco keeps the record itself, DNS-only: no lookup is needed to know visitors bypass the edge.
    const kept = Diagnostics.originLockWarnings(
      { ...LOCKED, provisionDns: true },
      answer([{ type: "A", value: "173.245.48.10", target: "cloudflare" }]),
    );
    assert.deepStrictEqual(
      kept.map(({ code, source }) => ({ code, source })),
      [{ code: "origin_lock_unproxied", source: "provider" }],
    );
    assert.deepStrictEqual(
      Diagnostics.originLockWarnings(
        { ...LOCKED, provisionDns: true, proxied: true },
        answer([{ type: "A", value: "173.245.48.10", target: "cloudflare" }]),
      ),
      [],
    );
  });

  it("says why a claim in order still waits", () => {
    const waiting = {
      active: false,
      address: OK,
      proofs: [],
      proof: "txt",
      foreign: null,
    } as const;
    assert.include(
      Diagnostics.summarize({ ...waiting, held: "taken" }),
      "another project verified an overlapping name first",
    );
    assert.include(
      Diagnostics.summarize({ ...waiting, held: "releasing" }),
      "still letting go of the name's previous route",
    );
    assert.strictEqual(
      Diagnostics.summarize({ ...waiting, active: true, held: null }),
      "DNS points at this node; verified by its TXT record.",
    );
  });
});
