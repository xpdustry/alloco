import { describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { ProblemError } from "../api/problem.ts";
import { finished, rebase, saveThenRestart, seedOf } from "./unitSave.ts";

const conflict = (code: string) =>
  new ProblemError({ type: "https://alloco.dev/problems/conflict", code, detail: code }, 409);

const APPROVAL = { status: "approval_required", requestId: "req_1" };
const CHANGE = { unit: { id: "unt_1" }, operationId: null };

describe("saveThenRestart", () => {
  it("restarts only once the edit was saved", async () => {
    const order: Array<string> = [];
    const outcome = await saveThenRestart(
      async () => {
        order.push("save");
        return CHANGE;
      },
      async () => {
        order.push("restart");
        return undefined;
      },
    );
    expect(outcome).toEqual({ kind: "restarted" });
    expect(order).toEqual(["save", "restart"]);
  });

  it("tells a stale edit apart and restarts nothing", async () => {
    const restart = vi.fn(async () => undefined);
    const outcome = await saveThenRestart(async () => {
      throw conflict("stale_revision");
    }, restart);
    expect(outcome).toEqual({ kind: "stale" });
    expect(finished(outcome)).toBe(false);
    expect(restart).not.toHaveBeenCalled();
  });

  it("reports any other refusal as it came, restarting nothing", async () => {
    const error = conflict("budget_exceeded");
    const restart = vi.fn(async () => undefined);
    const outcome = await saveThenRestart(async () => {
      throw error;
    }, restart);
    expect(outcome).toEqual({ kind: "refused", error });
    expect(restart).not.toHaveBeenCalled();
  });

  it("restarts nothing while the edit waits on approval", async () => {
    const restart = vi.fn(async () => undefined);
    expect(await saveThenRestart(async () => APPROVAL, restart)).toEqual({ kind: "approval" });
    expect(restart).not.toHaveBeenCalled();
  });

  it("keeps the edit saved when the restart fails", async () => {
    const error = new ProblemError(undefined, 0);
    const outcome = await saveThenRestart(
      async () => CHANGE,
      async () => {
        throw error;
      },
    );
    expect(outcome).toEqual({ kind: "restart-failed", error });
    expect(finished(outcome)).toBe(false);
  });

  it("says when the restart itself waits on approval", async () => {
    expect(
      await saveThenRestart(
        async () => CHANGE,
        async () => APPROVAL,
      ),
    ).toEqual({
      kind: "restart-approval",
    });
  });

  it("saves alone when no restart is asked", async () => {
    const outcome = await saveThenRestart(async () => CHANGE, null);
    expect(outcome).toEqual({ kind: "saved" });
    expect(finished(outcome)).toBe(true);
  });

  it("waits for a staged edit operation before restarting", async () => {
    const order: Array<string> = [];
    const outcome = await saveThenRestart(
      async () => {
        order.push("save");
        return { unit: { id: "unt_1" }, operationId: "op_1" };
      },
      async () => {
        order.push("restart");
        return undefined;
      },
      async (opId) => {
        order.push(`wait:${opId}`);
      },
    );
    expect(outcome).toEqual({ kind: "restarted" });
    expect(order).toEqual(["save", "wait:op_1", "restart"]);
  });

  it("reports failure and skips restart when a staged edit operation fails", async () => {
    const error = new Error("image not found");
    const restart = vi.fn(async () => undefined);
    const outcome = await saveThenRestart(
      async () => ({ unit: { id: "unt_1" }, operationId: "op_2" }),
      restart,
      async () => {
        throw error;
      },
    );
    expect(outcome).toEqual({ kind: "refused", error });
    expect(finished(outcome)).toBe(false);
    expect(restart).not.toHaveBeenCalled();
  });
});

describe("rebase", () => {
  const server = (over: Partial<Schemas["Unit"]> = {}): Schemas["Unit"] => ({
    id: "unt_1",
    projectId: "prj_1",
    name: "paper",
    kind: "app",
    recipeId: null,
    bridgeIp: "10.42.1.2",
    limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 },
    wantedState: "running",
    observedState: "running",
    runtime: { cause: null, runId: null, observedAt: null, startedAt: null },
    setup: null,
    config: null,
    startsAfter: [],
    revision: 3,
    createdAt: "2026-11-23T00:00:00Z",
    ...over,
  });

  it("keeps what the person changed and takes everything else from the server now", () => {
    const before = server();
    const now = server({
      limits: { cpuMillis: 1000, memoryMiB: 2048, pidsLimit: 523 },
      revision: 4,
    });
    const edit = { limits: { cpuMillis: 2000, memoryMiB: 1024, pidsLimit: 512 } };
    expect(rebase(edit, before, now)).toEqual({
      edit: { limits: { cpuMillis: 2000, memoryMiB: 2048, pidsLimit: 523 } },
      both: [],
    });
  });

  it("names a field both changed, and keeps the person's value there", () => {
    const before = server({ startsAfter: ["unt_a"] });
    const now = server({
      startsAfter: ["unt_b"],
      limits: { cpuMillis: 1500, memoryMiB: 1024, pidsLimit: 512 },
    });
    const edit = {
      startsAfter: ["unt_c"],
      limits: { cpuMillis: 2000, memoryMiB: 1024, pidsLimit: 512 },
    };
    expect(rebase(edit, before, now)).toEqual({
      edit: {
        startsAfter: ["unt_c"],
        limits: { cpuMillis: 2000, memoryMiB: 1024, pidsLimit: 512 },
      },
      both: ["CPU", "start order"],
    });
  });

  it("keeps a volume someone else mounted meanwhile, merging mounts volume by volume", () => {
    const mount = (volumeId: string, target: string, readOnly = false) => ({
      volumeId,
      target,
      readOnly,
    });
    const config = (...mounts: Array<ReturnType<typeof mount>>) => ({
      process: null,
      pinnedRecipeRevisionId: null,
      mounts: mounts.map((each) => ({ ...each, volumeName: each.volumeId })),
      pendingRestart: false,
    });
    const before = server({ config: config(mount("vol_a", "/data"), mount("vol_d", "/old")) });
    const now = server({
      config: config(mount("vol_a", "/data"), mount("vol_d", "/old"), mount("vol_b", "/b")),
      revision: 4,
    });
    // The person mounted C, made A read-only and unmounted D; someone else mounted B.
    const edit = { mounts: [mount("vol_a", "/data", true), mount("vol_c", "/c")] };
    expect(rebase(edit, before, now)).toEqual({
      edit: { mounts: [mount("vol_a", "/data", true), mount("vol_b", "/b"), mount("vol_c", "/c")] },
      both: [],
    });
  });

  it("keeps the process settings the person changed and takes the others from now", () => {
    const process = {
      image: "nextcloud:31",
      buildId: null,
      imageDigest: "sha256:1",
      user: null,
      runsAs: { uid: 33, gid: 33 },
      entrypoint: null,
      cmd: null,
      workingDir: null,
      console: false,
      stopGraceSeconds: null,
      tmpfs: [],
      capAdd: [],
      shmSizeBytes: null,
    };
    const config = (over: Partial<typeof process>) => ({
      process: { ...process, ...over },
      pinnedRecipeRevisionId: null,
      mounts: [],
      pendingRestart: false,
    });
    const before = server({ config: config({}) });
    const now = server({ config: config({ image: "nextcloud:32" }), revision: 4 });
    const edit = { process: { ...process, capAdd: ["CHOWN" as const], shmSizeBytes: 1 << 28 } };
    expect(rebase(edit, before, now)).toEqual({
      edit: {
        process: { ...process, image: "nextcloud:32", capAdd: ["CHOWN"], shmSizeBytes: 1 << 28 },
      },
      both: [],
    });
  });

  it("shows the rebased edit over the server now", () => {
    const now = server({ name: "survival", revision: 4 });
    const seeded = seedOf(now, { limits: { cpuMillis: 2000, memoryMiB: 1024, pidsLimit: 512 } });
    expect(seeded).toMatchObject({ name: "survival", revision: 4, limits: { cpuMillis: 2000 } });
  });
});
