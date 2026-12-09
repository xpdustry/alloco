import { describe, expect, it } from "vitest";

import { restartChips, restartNoteText, restartTitle } from "./restart.ts";

describe("restartChips", () => {
  it("names each kind of change once", () => {
    expect(
      restartChips(["image", "variables", "limits_live_failed", "startup_memory_flags"]),
    ).toEqual(["Image", "Variables", "Resources", "Memory start settings"]);
  });

  it("counts the changes in the title", () => {
    expect(restartTitle(["variables"])).toBe("Restart to apply 1 change");
    expect(restartTitle(["mounts", "ports", "files"])).toBe("Restart to apply 3 changes");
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
