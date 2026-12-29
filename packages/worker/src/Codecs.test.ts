import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";

import { compressed, zstdBound } from "./Codecs.ts";

const KiB = 1024;

it.each([0, 1, 511, 128 * KiB, 128 * KiB + 1, 3 * 1024 * KiB + 7])(
  "bounds what zstd makes of %i bytes it cannot compress",
  async (size) => {
    const random = NodeCrypto.randomBytes(size);
    const source = async function* () {
      for (let at = 0; at < size; at += 64 * KiB) yield random.subarray(at, at + 64 * KiB);
    };
    let bytes = 0;
    for await (const chunk of compressed("zstd", source())) bytes += chunk.byteLength;
    assert.isAtMost(bytes, zstdBound(size));
    assert.isAtMost(zstdBound(size), size + size / 256 + 64, "close enough to reserve room by");
  },
);
