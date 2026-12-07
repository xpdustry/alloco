import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as DnsCheck from "./DnsCheck.ts";

const failing = (code: string) => () =>
  Promise.reject(Object.assign(new Error("lookup"), { code }));

const NAME = "_alloco-verify.example.com";
const EXPECTED = "alloco-verify=0123456789abcdef0123456789abcdef";

/** `hasTxt` against a resolver whose TXT answers come from `txt`; addresses are never asked. */
const hasTxt = (txt: DnsCheck.Resolver["resolveTxt"], expected = EXPECTED) =>
  DnsCheck.DnsCheck.use((dns) => dns.hasTxt(NAME, expected)).pipe(
    Effect.provide(
      DnsCheck.layer({
        nodeAddresses: [],
        resolver: { resolve4: failing("ENODATA"), resolve6: failing("ENODATA"), resolveTxt: txt },
      }),
    ),
  );

/** `pointsAtNode` for a node at `nodeAddresses`, against fixed A and AAAA answers. */
const pointsAtNode = (
  nodeAddresses: ReadonlyArray<string>,
  answers: { readonly v4?: ReadonlyArray<string>; readonly v6?: ReadonlyArray<string> },
) =>
  DnsCheck.DnsCheck.use((dns) => dns.pointsAtNode("play.example.com", [])).pipe(
    Effect.provide(
      DnsCheck.layer({
        nodeAddresses,
        resolver: {
          resolve4: () => Promise.resolve(answers.v4 ?? []),
          resolve6: () => Promise.resolve(answers.v6 ?? []),
          resolveTxt: failing("ENODATA"),
        },
      }),
    ),
  );

describe("catalog/DnsCheck", () => {
  it.effect("matches the node's addresses however either side spells them", () =>
    Effect.gen(function* () {
      const expanded = yield* pointsAtNode(["2001:db8::1"], { v6: ["2001:0db8:0000:0000::1"] });
      assert.isTrue(expanded, "leading zeros and spelled-out zero groups are the same address");
      const upper = yield* pointsAtNode(["2001:DB8::1"], { v6: ["2001:db8::1"] });
      assert.isTrue(upper, "hex case does not matter");
      const both = yield* pointsAtNode(["203.0.113.7", "2001:db8::1"], {
        v4: ["203.0.113.7"],
        v6: ["2001:DB8:0:0:0:0:0:1"],
      });
      assert.isTrue(both);
      const dotted = yield* pointsAtNode(["2001:db8::c000:201"], { v6: ["2001:db8::192.0.2.1"] });
      assert.isTrue(dotted, "a dotted IPv4 tail spells the last two groups");
      const elsewhere = yield* pointsAtNode(["2001:db8::1"], { v6: ["2001:db8::2"] });
      assert.isFalse(elsewhere);
      const none = yield* pointsAtNode(["2001:db8::1"], {});
      assert.isFalse(none, "a name with no records points nowhere");
    }),
  );

  it.effect("joins each TXT record's strings and matches one record exactly", () =>
    Effect.gen(function* () {
      const records = () =>
        Promise.resolve([["v=spf1 -all"], ["alloco-verify=0123456789abcdef", "0123456789abcdef"]]);
      const whole = yield* hasTxt(records);
      assert.isTrue(whole);
      const prefix = yield* hasTxt(records, "alloco-verify=0123456789abcdef");
      assert.isFalse(prefix, "a prefix of a record is not the record");
    }),
  );

  it.effect("reads no records as no match, and any other failure as a failed lookup", () =>
    Effect.gen(function* () {
      const unknownName = yield* hasTxt(failing("ENOTFOUND"));
      assert.isFalse(unknownName);
      const noTxt = yield* hasTxt(failing("ENODATA"));
      assert.isFalse(noTxt);
      const failed = yield* Effect.flip(hasTxt(failing("ESERVFAIL")));
      assert.strictEqual(failed._tag, "DnsLookupFailed");
      assert.strictEqual(failed.detail, "ESERVFAIL");
    }),
  );
});
