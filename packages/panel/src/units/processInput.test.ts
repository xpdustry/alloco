import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { processInput } from "./ChangeDialogs.tsx";

const built: Schemas["UnitProcess"] = {
  image: "alloco.local/build:bld_1",
  buildId: "bld_1",
  imageDigest: "sha256:1",
  user: null,
  runsAs: { uid: 1001, gid: 1001 },
  entrypoint: null,
  cmd: ["serve", "--port 80"],
  workingDir: "/app",
  console: false,
  stopGraceSeconds: null,
  tmpfs: [{ path: "/run", sizeMiB: 64, mode: "1777" }],
};

describe("the process a server's edit sends", () => {
  it("is the one it read when nothing was typed", () => {
    expect(processInput(built, built.image, "serve\n--port 80")).toEqual(built);
  });

  it("keeps the build and the image's user with a new command", () => {
    expect(processInput(built, built.image, "serve")).toMatchObject({
      buildId: "bld_1",
      user: null,
      cmd: ["serve"],
    });
  });

  it("runs no build once another image is named, and the image's command once cleared", () => {
    expect(processInput(built, " nginx:1 ", "")).toMatchObject({
      image: "nginx:1",
      buildId: null,
      cmd: null,
    });
  });
});
