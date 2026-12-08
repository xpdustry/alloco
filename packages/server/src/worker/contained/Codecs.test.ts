import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";

import { bytesOf, compressed, zstdBound } from "./Codecs.ts";

const KiB = 1024;

const compressedSize = async (input: Uint8Array) => {
  let bytes = 0;
  const source = (async function* () {
    // Fed in pieces, as the backup's tar arrives.
    for (let offset = 0; offset < input.byteLength; offset += 64 * KiB) {
      yield input.subarray(offset, offset + 64 * KiB);
    }
  })();
  for await (const chunk of bytesOf(compressed(source, "zstd"))) bytes += chunk.byteLength;
  return bytes;
};

describe("zstdBound", () => {
  it("is ZSTD_COMPRESSBOUND", () => {
    assert.strictEqual(zstdBound(0), 64);
    assert.strictEqual(zstdBound(1000), 1000 + 3 + 63);
    assert.strictEqual(zstdBound(128 * KiB), 128 * KiB + 512);
    assert.strictEqual(zstdBound(1024 * KiB), 1024 * KiB + 4096);
  });

  it("holds what node:zlib's zstd stream makes of data it cannot compress", async () => {
    for (const size of [0, 1, 511, 128 * KiB, 128 * KiB + 1, 3 * 1024 * KiB + 7]) {
      const random = new Uint8Array(NodeCrypto.randomBytes(size));
      assert.isAtMost(await compressedSize(random), zstdBound(size), `${size} bytes`);
    }
  });
});
