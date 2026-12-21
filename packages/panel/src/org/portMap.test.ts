import { describe, expect, it } from "vitest";

import {
  laneOf,
  laneProblem,
  mapPieces,
  placeWithin,
  putBack,
  rangeWeight,
  spanOf,
  splitLane,
} from "./portMap.ts";
import { MAX_PORT } from "./ports.ts";

const piecesFor = (ranges: ReadonlyArray<readonly [number, number]>) =>
  mapPieces(
    [{ org: "me", ranges: ranges.map(([fromPort, toPort]) => ({ fromPort, toPort })) }],
    "me",
  );

describe("the public ports bar", () => {
  it("scales by range length, including single ports in the system band", () => {
    const pieces = piecesFor([
      [25, 25],
      [4190, 4190],
      [50000, 50009],
      [50100, 50199],
    ]);
    expect(pieces.filter((piece) => piece.kind === "own").map(rangeWeight)).toEqual([1, 1, 2, 3]);
    expect(pieces.every((piece) => rangeWeight(piece) >= 1)).toBe(true);
    expect(rangeWeight({ fromPort: 1, toPort: MAX_PORT })).toBeLessThan(6);
  });

  it("covers every port in order without merging adjacent allocations", () => {
    const pieces = piecesFor([
      [4190, 4190],
      [4191, 4191],
      [25_565, 25_600],
      [30_000, 30_099],
    ]);
    expect(pieces[0]?.fromPort).toBe(1);
    expect(pieces.filter((piece) => piece.kind === "own")).toHaveLength(4);
    for (const [index, piece] of pieces.entries()) {
      expect(piece.toPort + 1).toBe(pieces[index + 1]?.fromPort ?? MAX_PORT + 1);
    }
  });

  it("marks the actual share of used ports within a range", () => {
    const range = piecesFor([[2000, 2999]]).find((piece) => piece.kind === "own");
    if (range === undefined) throw new Error("no own piece");
    expect(placeWithin(range, { fromPort: 2000, toPort: 2999 })).toEqual({ left: 0, width: 1 });
    expect(placeWithin(range, { fromPort: 2250, toPort: 2499 })).toEqual({
      left: 0.25,
      width: 0.25,
    });
    expect(placeWithin(range, { fromPort: 2999, toPort: 2999 })).toEqual({
      left: 0.999,
      width: 0.001,
    });
  });
});

describe("a typed port range", () => {
  it("comes back whole after a split part gave up a used port", () => {
    const original = [{ fromPort: 4000, toPort: 4099 }];
    const [first, second] = splitLane({ key: 0, from: "4000", to: "4099" }, 1);
    if (first === undefined || second === undefined) throw new Error("not split");
    const restored = putBack([first, { ...second, to: "4080" }], original, [4090]);
    expect(restored.map(spanOf)).toEqual(original);
    // A range that reaches past it was added on purpose, and stays to be corrected.
    const added = { key: 2, from: "4070", to: "4199" };
    expect(putBack([first, added], original, [4090])).toContainEqual(added);
  });

  const lane = (from: string, to: string) => ({ key: 0, from, to });

  it("moves an existing single port without accidentally growing its range", () => {
    const single = laneOf({ fromPort: 4190, toPort: 4190 }, 0);
    expect(spanOf({ ...single, from: "4189" })).toEqual({ fromPort: 4189, toPort: 4189 });
  });

  it("is a single port when its end is left empty", () => {
    expect(spanOf(lane("4190", ""))).toEqual({ fromPort: 4190, toPort: 4190 });
    expect(spanOf(lane("4190", "4200"))).toEqual({ fromPort: 4190, toPort: 4200 });
    expect(spanOf(lane("", "4200"))).toBeNull();
    expect(spanOf(lane("4200", "4190"))).toBeNull();
  });

  it("says what is wrong in the words the Add range dialog uses", () => {
    const problem = (from: string, to: string) => laneProblem([lane(from, to)], 0, [])?.message;
    expect(problem("4190", "")).toBeUndefined();
    expect(problem("", "")).toBe("Enter a start port.");
    expect(problem("", "4200")).toBe("Enter a start port.");
    expect(problem("70000", "")).toBe("Ports must be between 1 and 65535.");
    expect(problem("4200", "4190")).toBe("End port must be greater than or equal to start port.");
    expect(problem("80", "")).toBe("Reserved by the gateway (80).");
  });
});
