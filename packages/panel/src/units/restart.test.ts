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
  it("says the limit is live and what /tmp keeps until the next restart", () => {
    expect(
      restartNoteText({ code: "tmp_size_stale", paths: ["/tmp"], sizeMiB: 512, nextSizeMiB: 1024 }),
    ).toBe(
      "The new memory limit is live. Temporary storage in /tmp keeps its 512 MiB cap until the next restart, which grows it to 1 GiB.",
    );
  });

  it("says a lower limit shrinks it", () => {
    expect(
      restartNoteText({
        code: "tmp_size_stale",
        paths: ["/var/tmp", "/dev/shm"],
        sizeMiB: 128,
        nextSizeMiB: 64,
      }),
    ).toBe(
      "The new memory limit is live. Temporary storage in /var/tmp and /dev/shm keeps its 128 MiB cap until the next restart, which shrinks it to 64 MiB.",
    );
  });

  it("lists every path it holds", () => {
    expect(
      restartNoteText({
        code: "tmp_size_stale",
        paths: ["/tmp", "/var/tmp", "/dev/shm"],
        sizeMiB: 128,
        nextSizeMiB: 256,
      }),
    ).toContain("in /tmp, /var/tmp and /dev/shm keeps its 128 MiB cap");
  });
});
