import { describe, expect, it } from "vitest";

import {
  laneProblem,
  mapPieces,
  placePieces,
  placeWithin,
  POOL_START,
  positionOf,
  spanOf,
} from "./portMap.ts";
import { MAX_PORT } from "./ports.ts";

const placedFor = (ranges: ReadonlyArray<readonly [number, number]>) =>
  placePieces(
    mapPieces(
      [{ org: "me", ranges: ranges.map(([fromPort, toPort]) => ({ fromPort, toPort })) }],
      "me",
    ),
  );

describe("the public ports bar", () => {
  it("lays every port out on one scale, from port 1 to the last", () => {
    expect(positionOf(1)).toBe(0);
    expect(positionOf(MAX_PORT + 1)).toBeCloseTo(1, 12);
    expect(positionOf(POOL_START + 1) - positionOf(POOL_START)).toBeLessThan(0.002);
    let rising = true;
    for (let port = 1; port <= MAX_PORT; port += 1) {
      rising &&= positionOf(port + 1) > positionOf(port);
    }
    expect(rising).toBe(true);
  });

  it("gives each doubling of the pool the same width", () => {
    const octave = positionOf(2048) - positionOf(1024);
    expect(positionOf(4096) - positionOf(2048)).toBeCloseTo(octave, 12);
    expect(positionOf(65_536) - positionOf(32_768)).toBeCloseTo(octave, 12);
  });

  it("draws a single port as a sliver, not a block", () => {
    const port = placedFor([[4190, 4190]]).find((piece) => piece.kind === "own");
    expect(port?.fromPort).toBe(4190);
    expect(port?.width).toBeLessThan(0.001);
    expect(port?.left).toBeCloseTo(positionOf(4190), 12);
  });

  it("tiles the bar without gaps, however the ports are split", () => {
    const placed = placedFor([
      [4190, 4190],
      [25_565, 25_600],
      [30_000, 30_099],
    ]);
    expect(placed[0]?.left).toBe(0);
    for (const [index, piece] of placed.entries()) {
      const next = placed[index + 1];
      expect(piece.left + piece.width).toBeCloseTo(next?.left ?? 1, 12);
    }
    const alone = placedFor([[25_565, 25_600]]).find((piece) => piece.kind === "own");
    const among = placed.find((piece) => piece.fromPort === 25_565);
    expect(among?.left).toBe(alone?.left);
    expect(among?.width).toBe(alone?.width);
  });

  it("marks used ports inside their range on the same scale", () => {
    const range = placedFor([[2000, 2999]]).find((piece) => piece.kind === "own");
    if (range === undefined) throw new Error("no own piece");
    expect(placeWithin(range, { fromPort: 2000, toPort: 2999 })).toEqual({ left: 0, width: 1 });
    const last = placeWithin(range, { fromPort: 2999, toPort: 2999 });
    expect(last.left + last.width).toBeCloseTo(1, 12);
    expect(last.width).toBeLessThan(0.002);
  });
});

describe("a typed port range", () => {
  const lane = (from: string, to: string) => ({ key: 0, from, to });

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
