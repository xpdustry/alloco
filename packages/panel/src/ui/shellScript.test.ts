import { describe, expect, it } from "vitest";

import { isShellScript } from "./shellScript.ts";

describe("shell variable hints", () => {
  it.each(["start.sh", "start.bash", "start.zsh", "START.SH", ".bashrc", ".zprofile"])(
    "recognises %s",
    (name) => {
      expect(isShellScript("/data/" + name, "")).toBe(true);
    },
  );
  it.each([
    "#!/bin/sh",
    "#! /usr/local/bin/bash -e",
    "#!/usr/bin/env zsh",
    "#!/usr/bin/env -S bash -eu",
    "#!/bin/dash\r",
  ])("recognises %s without an extension", (line) => {
    expect(isShellScript("/data/start", line + "\nexec server")).toBe(true);
  });
  it.each([
    "#!/usr/bin/env python3 bash",
    "#!/bin/bashful",
    "#!/bin/shim",
    "text\n#!/bin/bash",
    "#!/usr/bin/env\nbash",
    "",
  ])("ignores %s", (text) => {
    expect(isShellScript("/data/start", text)).toBe(false);
  });
  it("uses the interpreter when it disagrees with the extension", () => {
    expect(isShellScript("start.sh", "#!/usr/bin/python3")).toBe(false);
  });
});
