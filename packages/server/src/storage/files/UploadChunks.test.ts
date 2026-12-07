import { assert, describe, it } from "@effect/vitest";

import {
  checkChunk,
  checkPart,
  checkWhole,
  partOf,
  partPlan,
  UPLOAD_CHUNK_BYTES,
} from "./UploadChunks.ts";

const CHUNK = UPLOAD_CHUNK_BYTES;

describe("UploadChunks", () => {
  it("plans no part for an empty upload, and a short last part otherwise", () => {
    assert.deepStrictEqual(partPlan(0), []);
    assert.deepStrictEqual(partPlan(5), [{ index: 0, name: "part-0", offset: 0, bytes: 5 }]);
    assert.deepStrictEqual(partPlan(CHUNK + 5), [
      { index: 0, name: "part-0", offset: 0, bytes: CHUNK },
      { index: 1, name: "part-1", offset: CHUNK, bytes: 5 },
    ]);
    assert.deepStrictEqual(
      partPlan(2 * CHUNK).map((part) => part.bytes),
      [CHUNK, CHUNK],
    );
  });

  it("names a chunk's part after where it starts", () => {
    assert.deepStrictEqual(
      [partOf(0), partOf(CHUNK), partOf(3 * CHUNK)],
      ["part-0", "part-1", "part-3"],
    );
  });

  it.each([
    ["a full chunk where it stands", { offset: 0, totalBytes: CHUNK + 5 }, 0, CHUNK, undefined],
    ["the rest of the upload", { offset: CHUNK, totalBytes: CHUNK + 5 }, CHUNK, 5, undefined],
    [
      "a chunk after completion",
      { offset: 5, totalBytes: 5, completed: true },
      5,
      0,
      "the upload is already complete",
    ],
    [
      "a chunk elsewhere",
      { offset: CHUNK, totalBytes: 2 * CHUNK },
      0,
      CHUNK,
      `Resume the upload at byte ${CHUNK}`,
    ],
    [
      "a chunk past the end",
      { offset: 0, totalBytes: 5 },
      0,
      6,
      "Chunk exceeds the declared upload size of 5 bytes",
    ],
    [
      "a short chunk before the end",
      { offset: 0, totalBytes: CHUNK + 5 },
      0,
      10,
      `Send ${CHUNK} bytes per chunk, or the remaining bytes for the final chunk`,
    ],
    [
      "an empty chunk",
      { offset: 0, totalBytes: 0 },
      0,
      0,
      `Send ${CHUNK} bytes per chunk, or the remaining bytes for the final chunk`,
    ],
  ] as const)("checks %s", (_, progress, offset, length, reason) => {
    assert.strictEqual(checkChunk({ completed: false, ...progress }, offset, length), reason);
  });

  it("refuses a part of the wrong length and an upload still missing bytes", () => {
    const [first, last] = partPlan(CHUNK + 5);
    if (first === undefined || last === undefined) return assert.fail("two parts");
    assert.isUndefined(checkPart(first, CHUNK));
    assert.strictEqual(checkPart(last, 3), "Upload part 1 has 3 bytes. Expected 5.");
    assert.strictEqual(
      checkWhole({ offset: CHUNK, totalBytes: CHUNK + 5, completed: false }),
      "5 bytes are still missing",
    );
    assert.isUndefined(checkWhole({ offset: 5, totalBytes: 5, completed: false }));
  });
});
