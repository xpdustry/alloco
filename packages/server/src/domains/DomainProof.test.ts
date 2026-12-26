import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";

import {
  type Facts,
  type Rival,
  foreignOf,
  hindrance,
  standing,
  unsettled,
} from "./DomainProof.ts";

const NOTHING: Facts = {
  zone: "example.com",
  proven: false,
  foreign: null,
  rivals: [],
  approval: null,
  cloudflare: [],
};
const EXEMPT: Facts = { ...NOTHING, approval: "*.example.com" };
const PROVEN = { by: "zone", detail: "Another organisation has proven example.com." } as const;

const MINUTE = 60_000;
const rival = (number: number, status: string | null, seenAt: number | null): Rival => ({
  id: Ids.IntegrationId.make(`int_0000000000000000000000000${number}`),
  zone: "example.com",
  credential: Ids.SecretVersionId.make(`scv_0000000000000000000000000${number}`),
  status,
  seenAt,
});

describe("domains/DomainProof", () => {
  it("gives no proof by default", () => {
    assert.isNull(standing(NOTHING));
  });

  it("prefers the zone the organisation proved to anything a node admin approved", () => {
    assert.deepStrictEqual(standing({ ...EXEMPT, proven: true }), {
      method: "zone",
      zone: "example.com",
    });
  });

  it("names the approved domain a claim rests on", () => {
    assert.deepStrictEqual(standing(EXEMPT), { method: "org_override", zone: "*.example.com" });
  });

  it("gives no proofless way into what another organisation has shown to be its own", () => {
    assert.isNull(standing({ ...EXEMPT, foreign: PROVEN }));
  });

  it("counts another organisation's Cloudflare zone while Cloudflare calls it active, or has no standing answer", () => {
    const now = 60 * MINUTE;
    const stops = (status: string | null, age: number | null) =>
      foreignOf(false, "example.com", [rival(1, status, age === null ? null : now - age)], now);
    const active = {
      by: "cloudflare",
      detail: "Another organisation's Cloudflare integration holds example.com active.",
    };
    assert.deepStrictEqual(stops("active", 0), active);
    assert.deepStrictEqual(stops("active", 60 * MINUTE), active, "however long ago it said so");
    const unanswered = {
      by: "unanswered",
      detail:
        "Another organisation's Cloudflare integration names example.com, and Cloudflare has not said whether it holds it now.",
    };
    assert.deepStrictEqual(stops(null, null), unanswered, "nothing said yet is not a no");
    for (const status of ["pending", "initializing", "moved", "deleted", "unseen", "unknown"]) {
      assert.isNull(stops(status, 0), status);
      assert.isNull(stops(status, MINUTE - 1), status);
      // The zone may have become active since: an old "not active" is no answer.
      assert.deepStrictEqual(stops(status, MINUTE), unanswered, status);
    }
    assert.deepStrictEqual(
      foreignOf(false, "example.com", [rival(1, "pending", now), rival(2, "active", 0)], now),
      active,
      "one active zone among them is enough",
    );
    assert.deepStrictEqual(
      foreignOf(false, "example.com", [rival(1, "pending", now), rival(2, "moved", 0)], now),
      unanswered,
      "every one of them must have answered",
    );
    assert.deepStrictEqual(
      foreignOf(true, "example.com", [rival(1, "pending", 0)], now),
      PROVEN,
      "a proven zone needs no Cloudflare",
    );
  });

  it("gives no proofless way while Cloudflare has an answer to give, and tells only whom it could help", () => {
    const open = foreignOf(false, "example.com", [rival(1, "pending", 0)], 2 * MINUTE);
    assert.isNull(standing({ ...EXEMPT, foreign: open }));
    assert.strictEqual(
      hindrance({ ...EXEMPT, foreign: open }),
      "Another organisation's Cloudflare integration names example.com, and Cloudflare has not said whether it holds it now. alloco asks again within a minute; a proof of the claim's own, such as its TXT record, waits for no such answer.",
    );
    assert.isNull(hindrance({ ...NOTHING, foreign: open }), "no answer would help it");
    assert.strictEqual(
      hindrance({ ...NOTHING, foreign: PROVEN }),
      "Another organisation has proven example.com. This claim needs a proof of its own.",
    );
    assert.isNull(hindrance(EXEMPT));
  });

  it("asks Cloudflare again only of what could change an approved claim's standing", () => {
    const now = 60 * MINUTE;
    const never = new Map<Ids.IntegrationId, number>();
    const rivals = [
      rival(1, "active", now - MINUTE),
      rival(2, "pending", now - 6 * MINUTE),
      rival(3, null, null),
      rival(4, "active", now - 5 * MINUTE),
      rival(5, "pending", now - MINUTE + 1),
      rival(6, "pending", now - MINUTE),
    ];
    const facts = { ...EXEMPT, rivals };
    assert.deepStrictEqual(
      unsettled(facts, now, never).map((asked) => asked.id),
      [rivals[2]?.id, rivals[1]?.id, rivals[3]?.id, rivals[5]?.id],
      "the never asked first, then the oldest answer; an active one stands longer than any other",
    );
    // Nothing Cloudflare could say changes these.
    assert.deepStrictEqual(unsettled({ ...NOTHING, rivals }, now, never), []);
    assert.deepStrictEqual(unsettled({ ...facts, foreign: PROVEN }, now, never), []);
    assert.deepStrictEqual(
      unsettled({ ...facts, proven: true }, now, never),
      unsettled(facts, now, never),
      "a proven zone gives a proof, not a claim served before its DNS points here",
    );
    const crowd = Array.from({ length: 9 }, (_, index) => rival(index, "pending", index));
    assert.deepStrictEqual(
      unsettled({ ...EXEMPT, rivals: crowd }, now, never).map((asked) => asked.seenAt),
      [0, 1, 2, 3, 4, 5, 6, 7, 8],
      "all in one check, oldest first",
    );
    // One asked a moment ago is not asked again, whatever came of it: the next in line is.
    const asked = new Map(
      crowd.slice(0, 4).map((each, index) => [each.id, now - (index === 0 ? MINUTE : 1)] as const),
    );
    assert.deepStrictEqual(
      unsettled({ ...EXEMPT, rivals: crowd }, now, asked).map((each) => each.seenAt),
      [0, 4, 5, 6, 7, 8],
    );
  });
});
