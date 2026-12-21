import { describe, expect, it } from "vitest";

import { visibleFrame } from "./viewport.ts";

const phone = { layoutHeight: 844, top: 0, height: 844 };

describe("the frame a soft keyboard leaves visible", () => {
  it("sits above the keyboard, wherever the browser panned the page", () => {
    expect(visibleFrame({ ...phone, height: 544 })).toEqual({
      top: 0,
      height: 544,
      covered: 300,
      keyboard: "open",
    });
    expect(visibleFrame({ ...phone, height: 544, top: 300 })).toEqual({
      top: 300,
      height: 544,
      covered: 0,
      keyboard: "open",
    });
  });

  it("follows a hardware keyboard's shortcut bar without calling it a keyboard", () => {
    expect(visibleFrame({ ...phone, height: 789 })).toEqual({
      top: 0,
      height: 789,
      covered: 55,
      keyboard: null,
    });
  });

  it("leaves the whole page alone at rest, through subpixel jitter and once the browser resized it", () => {
    expect(visibleFrame(phone)).toBeNull();
    expect(visibleFrame({ ...phone, layoutHeight: 844.8 })).toBeNull();
    // iOS can leave the page panned after the keyboard closes.
    expect(visibleFrame({ ...phone, top: 24 })).toBeNull();
    expect(visibleFrame({ ...phone, layoutHeight: 544, height: 544 })).toBeNull();
  });

  it("says when a phone on its side has room for little more than the field", () => {
    expect(visibleFrame({ layoutHeight: 304, top: 24, height: 67 })).toEqual({
      top: 24,
      height: 67,
      covered: 213,
      keyboard: "tight",
    });
  });
});
