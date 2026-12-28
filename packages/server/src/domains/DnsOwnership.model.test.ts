import { assert, it } from "@effect/vitest";

import { locate, owns } from "./DnsOwnership.ts";

const row = { id: "request", type: "A", name: "example.com", created_at: 0 };
const day = 86_400_000;
const exact = "alloco node request";
const legacy = "alloco request";

it.each([
  { retiring: false, at: day - 1, missing: "create" },
  { retiring: false, at: day, missing: "create" },
  { retiring: true, at: day - 1, missing: "pending" },
  { retiring: true, at: day, missing: "forget" },
])("adopts only an exact match, otherwise $missing at $at", ({ retiring, at, missing }) => {
  for (const name of [row.name, "other"]) {
    for (const type of [row.type, "AAAA"]) {
      for (const comment of [exact, legacy]) {
        const match = { id: "found", name, type, comment };
        const action = locate("node", row, [match], retiring, at);
        if (name === row.name && type === row.type && comment === exact) {
          assert.deepStrictEqual(action, { _tag: "adopted", id: match.id });
        } else {
          assert.strictEqual(action._tag, missing);
        }
      }
    }
  }
});

it.each([
  { comment: exact, adopted: true, tracked: true },
  { comment: legacy, adopted: false, tracked: true },
  { comment: "alloco other request", adopted: false, tracked: false },
  { comment: null, adopted: false, tracked: false },
])(
  "checks ownership again on reading the record marked $comment",
  ({ comment, adopted, tracked }) => {
    const live = { ...row, comment, content: "", proxied: false };
    assert.strictEqual(owns("node", row, { _tag: "adopted", id: "found" }, live), adopted);
    assert.strictEqual(owns("node", row, { _tag: "tracked", id: "stored" }, live), tracked);
  },
);
