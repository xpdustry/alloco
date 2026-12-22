import { describe, expect, it } from "vitest";

import {
  clampOffset,
  damp,
  recordSample,
  releaseTravel,
  releaseVelocity,
  type Sample,
  settleDuration,
  shouldDismiss,
  shouldSuppressClick,
} from "./sheetPhysics.ts";

describe("phone sheet physics", () => {
  it("follows the finger down to its height, and resists more the further it is pulled up", () => {
    expect(clampOffset(0, 420)).toBe(0);
    expect(clampOffset(160, 420)).toBe(160);
    expect(clampOffset(600, 420)).toBe(420);

    const light = damp(-20);
    const strong = damp(-200);
    expect(light).toBeLessThan(0);
    expect(light).toBeGreaterThan(-10);
    expect(strong).toBeLessThan(light);
    expect(damp(-2000)).toBeGreaterThan(-48);
  });

  it("drops only the click a pointer sends after a drag, never a keyboard's", () => {
    expect(shouldSuppressClick(true, 1)).toBe(true);
    expect(shouldSuppressClick(true, 0)).toBe(false);
    expect(shouldSuppressClick(false, 1)).toBe(false);
  });

  it("reads the release velocity from the last 100 ms, and none after a pause", () => {
    const samples: Array<Sample> = [];
    // A slow start, then a quick flick over the last 60 ms.
    recordSample(samples, 100, 0);
    recordSample(samples, 110, 200);
    recordSample(samples, 150, 230);
    recordSample(samples, 200, 260);
    expect(releaseVelocity(samples, 265)).toBeCloseTo((200 - 110) / 60, 4);
    // A flick reaches as far as the window, not the whole drag.
    expect(releaseTravel(samples)).toBe(90);
    // Holding still before lifting cancels the flick.
    expect(releaseVelocity(samples, 400)).toBe(0);
    // A browser that delivers the whole move at once still reads one.
    expect(
      releaseVelocity(
        [
          { y: 0, t: 0 },
          { y: 76, t: 80 },
        ],
        80,
      ),
    ).toBeCloseTo(0.95, 2);
  });

  it("closes on a quick flick down and stays on one up, whatever the distance", () => {
    const sheet = { span: 420 };
    expect(shouldDismiss({ ...sheet, offset: 60, velocity: 0.7, travel: 60 })).toBe(true);
    expect(shouldDismiss({ ...sheet, offset: 220, velocity: -0.6, travel: -40 })).toBe(false);
    // A twitch under 16 px is not a flick.
    expect(shouldDismiss({ ...sheet, offset: 10, velocity: 0.9, travel: 10 })).toBe(false);
  });

  it("otherwise closes past a quarter of its height, at most 140 px", () => {
    expect(shouldDismiss({ span: 420, offset: 110, velocity: 0.1, travel: 110 })).toBe(true);
    expect(shouldDismiss({ span: 420, offset: 80, velocity: 0.1, travel: 80 })).toBe(false);
    expect(shouldDismiss({ span: 900, offset: 150, velocity: 0, travel: 150 })).toBe(true);
    expect(shouldDismiss({ span: 900, offset: 130, velocity: 0, travel: 130 })).toBe(false);
  });

  it("settles at once under reduced motion, and faster after a quick throw", () => {
    expect(settleDuration(160, 420, 0.5, 420, true)).toBe(0);
    expect(settleDuration(0, 0, 0, 420, false)).toBe(0);
    expect(settleDuration(40, 0, 0, 420, false)).toBeLessThan(220);
    expect(settleDuration(160, 420, 2.5, 420, false)).toBeLessThan(
      settleDuration(160, 420, 0, 420, false),
    );
  });
});
