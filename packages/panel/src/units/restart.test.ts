import { describe, expect, it } from "vitest";

import { restartLabel, restartNoteText, restartSummary } from "./restart.ts";

describe("restartSummary", () => {
  it("lists affected areas without claiming an edit count", () => {
    expect(restartSummary(["variables", "variables"])).toBe(
      "The next restart applies changes to variables.",
    );
    expect(restartSummary(["mounts", "ports", "files"])).toBe(
      "The next restart applies changes to volume mounts, ports, and managed files.",
    );
    expect(restartSummary([])).toBe("The next restart applies saved changes.");
  });

  it("distinguishes limits that can be retried live", () => {
    expect(restartLabel(["limits_live_failed"])).toBe("Limits pending");
    expect(restartLabel(["limits_live_failed", "ports"])).toBe("Restart needed");
    expect(restartSummary(["limits_live_failed"])).toContain("retry");
    expect(restartSummary(["startup_memory_flags"])).not.toContain("retry");
  });
});

describe("restartNoteText", () => {
  it("says what /tmp keeps until the next restart", () => {
    expect(
      restartNoteText({ code: "tmp_size_stale", paths: ["/tmp"], sizeMiB: 512, nextSizeMiB: 1024 }),
    ).toBe("/tmp stays at 512 MiB until next restart, then 1 GiB.");
  });

  it("lists every path it holds", () => {
    expect(
      restartNoteText({
        code: "tmp_size_stale",
        paths: ["/tmp", "/var/tmp", "/dev/shm"],
        sizeMiB: 128,
        nextSizeMiB: 256,
      }),
    ).toBe("/tmp, /var/tmp and /dev/shm stay at 128 MiB until next restart, then 256 MiB.");
  });
});
