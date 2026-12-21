import { Bytes } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import { buildDraftOf, buildSettingsOf, startDraftOf, startSettingsOf } from "./settingsDraft.ts";

const DEFAULT_BUILD = {
  cpuMillis: 2000,
  memoryBytes: 4 * Bytes.GiB,
  diskBytes: 20 * Bytes.GiB,
  timeoutMinutes: 30,
};

describe("build settings", () => {
  it("round-trips through the form in cores and GiB", () => {
    const draft = buildDraftOf(DEFAULT_BUILD);
    expect(draft).toEqual({ cores: "2", memoryGiB: "4", diskGiB: "20", timeoutMinutes: "30" });
    expect(buildSettingsOf(draft, DEFAULT_BUILD)).toEqual(DEFAULT_BUILD);
  });

  it("takes half cores and half GiB", () => {
    const draft = { ...buildDraftOf(DEFAULT_BUILD), cores: "1.5", memoryGiB: "2.5" };
    expect(buildSettingsOf(draft, DEFAULT_BUILD)).toMatchObject({
      cpuMillis: 1500,
      memoryBytes: 2.5 * Bytes.GiB,
    });
  });

  it("sends an amount its decimals cannot show as it was, unless it changed", () => {
    const saved = { ...DEFAULT_BUILD, memoryBytes: 1.0625 * Bytes.GiB };
    const draft = { ...buildDraftOf(saved), timeoutMinutes: "45" };
    expect(buildSettingsOf(draft, saved)).toEqual({ ...saved, timeoutMinutes: 45 });
    expect(buildSettingsOf({ ...draft, memoryGiB: "1.5" }, saved)).toMatchObject({
      memoryBytes: 1.5 * Bytes.GiB,
    });
  });

  it("says which field is out of range", () => {
    const draft = buildDraftOf(DEFAULT_BUILD);
    expect(buildSettingsOf({ ...draft, diskGiB: "1" }, DEFAULT_BUILD)).toBe(
      "Disk must be between 2 and 1024 GiB.",
    );
    expect(buildSettingsOf({ ...draft, cores: "" }, DEFAULT_BUILD)).toBe("CPU must be a number.");
    expect(buildSettingsOf({ ...draft, timeoutMinutes: "2.5" }, DEFAULT_BUILD)).toBe(
      "Timeout must be a whole number.",
    );
  });
});

describe("start settings", () => {
  it("round-trips through the form", () => {
    const settings = { maxConcurrentStarts: 4, readyTimeoutSeconds: 300 };
    expect(startSettingsOf(startDraftOf(settings))).toEqual(settings);
  });

  it("refuses a ready timeout under five seconds", () => {
    expect(startSettingsOf({ maxConcurrentStarts: "4", readyTimeoutSeconds: "2" })).toBe(
      "Ready timeout must be between 5 and 3600 s.",
    );
  });
});
