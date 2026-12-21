import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import {
  NO_PROCESS_TEXT,
  processDraftOf,
  processFieldsOf,
  processEditProblem,
  processInput,
  processTextProblem,
  shmProblem,
  userIn,
} from "./processText.ts";

const MiB = 1024 * 1024;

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
  tmpfs: [{ path: "/run/app", sizeMiB: 16, mode: "0755" }],
  capAdd: [],
  shmSizeBytes: null,
  readiness: { type: "running" },
};

const draft = processDraftOf(built);

describe("the process a server's edit sends", () => {
  it("is the one it read when nothing was typed", () => {
    expect(processInput(built, draft)).toEqual(built);
  });

  it("keeps what it cannot show exactly while untouched", () => {
    const odd = {
      ...built,
      cmd: ["sh", "-c", "echo one\necho two"],
      shmSizeBytes: 100 * MiB + 1,
      user: { uid: 33, gid: 33 },
    };
    expect(processInput(odd, { ...processDraftOf(odd), console: true })).toEqual({
      ...odd,
      console: true,
    });
  });

  it("keeps the build and the image's user with a new command", () => {
    expect(processInput(built, { ...draft, command: "serve" })).toMatchObject({
      buildId: "bld_1",
      user: null,
      cmd: ["serve"],
    });
  });

  it("runs no build once another image is named, and the image's command once cleared", () => {
    expect(processInput(built, { ...draft, image: " nginx:1 ", command: "" })).toMatchObject({
      image: "nginx:1",
      buildId: null,
      cmd: null,
    });
  });

  it("changes every other setting a stock privilege-dropping image needs", () => {
    expect(
      processInput(built, {
        ...draft,
        user: "0",
        entrypoint: "/entrypoint.sh\n",
        workingDir: "",
        tmpfs: ["/run/app", "/var/www/tmp"],
        capAdd: ["SETGID", "CHOWN", "SETUID"],
        shmMiB: "256",
      }),
    ).toMatchObject({
      user: { uid: 0, gid: 0 },
      entrypoint: ["/entrypoint.sh"],
      workingDir: null,
      tmpfs: [{ path: "/run/app", sizeMiB: 16, mode: "0755" }, { path: "/var/www/tmp" }],
      capAdd: ["CHOWN", "SETUID", "SETGID"],
      shmSizeBytes: 256 * MiB,
    });
  });

  it("goes back to the defaults once cleared", () => {
    const set = { ...built, capAdd: ["CHOWN" as const], shmSizeBytes: 64 * MiB };
    expect(
      processInput(set, { ...processDraftOf(set), capAdd: [], shmMiB: "", user: "" }),
    ).toMatchObject({ capAdd: [], shmSizeBytes: null, user: null });
  });
});

describe("process settings as typed", () => {
  it("runs as one id for both, or UID:GID", () => {
    expect(userIn("1000")).toEqual({ uid: 1000, gid: 1000 });
    expect(userIn("33:100")).toEqual({ uid: 33, gid: 100 });
    for (const bad of ["", "-1", "1.5", "a", "1:2:3", "1:"]) expect(userIn(bad)).toBeNull();
  });

  it("refuses a /dev/shm that is no whole MiB, or past the memory limit", () => {
    const with_ = (shmMiB: string) => processTextProblem({ ...NO_PROCESS_TEXT, shmMiB });
    expect(with_("")).toBeNull();
    expect(with_("513")).toBeNull();
    expect(with_("0")).toMatch(/whole number/u);
    expect(with_("1.5")).toMatch(/whole number/u);
    expect(shmProblem(null, 512)).toBeNull();
    expect(shmProblem(512 * MiB, 512)).toBeNull();
    expect(shmProblem(513 * MiB, 512)).toMatch(/at most the memory limit, 512 MiB/u);
  });

  it("names only what was set for a new process", () => {
    expect(processFieldsOf(NO_PROCESS_TEXT)).toEqual({});
    expect(
      processFieldsOf({ ...NO_PROCESS_TEXT, capAdd: ["SETUID", "CHOWN"], shmMiB: "128" }),
    ).toEqual({ capAdd: ["CHOWN", "SETUID"], shmSizeBytes: 128 * MiB });
  });
});

describe("an edit's problem", () => {
  const odd: Schemas["UnitProcess"] = {
    ...built,
    tmpfs: [{ path: "/run/a\nb", sizeMiB: 16, mode: "0755" }],
    shmSizeBytes: 1_500_000,
  };
  const shown = processDraftOf(odd);

  it("checks what it cannot show as it is kept while untouched", () => {
    expect(shown.shmMiB).toBe("1.431");
    expect(processEditProblem(odd, { ...shown, console: true }, 1024)).toBeNull();
    expect(processEditProblem(odd, shown, 1)).toMatch(/at most the memory limit, 1 MiB/u);
  });

  it("reads what was typed differently", () => {
    expect(processEditProblem(odd, { ...shown, shmMiB: "1.5" }, 1024)).toMatch(/whole number/u);
    expect(processEditProblem(odd, { ...shown, shmMiB: "2048" }, 1024)).toMatch(/1024 MiB/u);
    expect(processEditProblem(odd, { ...shown, shmMiB: "" }, 1)).toBeNull();
    expect(processEditProblem(odd, { ...shown, tmpfs: ["run"] }, 1024)).toMatch(/scratch path/u);
  });
});
