import { assert, it } from "@effect/vitest";

import { bareOrigin } from "./BareOrigin.ts";

it.each([
  [" https://node.example ", "https://node.example"],
  ["https://node.example:8443/", "https://node.example:8443"],
  ["http://[::1]:80", "http://[::1]"],
  ["https://user@node.example", undefined],
  ["https://:password@node.example", undefined],
  ["https://node.example/path", undefined],
  ["https://node.example?", undefined],
  ["https://node.example#top", undefined],
  ["ftp://node.example", undefined],
  ["node.example", undefined],
])("reads the origin of %j as %j", (address, origin) => {
  assert.strictEqual(bareOrigin(address), origin);
});
