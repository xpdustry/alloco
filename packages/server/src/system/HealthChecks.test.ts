import { Ids } from "@alloco/contract";
import type { NodeProbe } from "@alloco/runtime/host/HostResults.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import * as AddressPool from "#catalog/AddressPool.ts";
import { DEFAULT } from "#domains/GatewayPorts.ts";

import {
  addressPool,
  gatewayPorts,
  lastUpdate,
  lsm,
  offsiteBackup,
  projectQuotas,
  storageHeadroom,
} from "./HealthChecks.ts";
import type { State } from "./OffsiteBackups.ts";
import { stepsOf } from "./TestHealth.ts";

const GiB = 1024 ** 3;

const disk = (freeGiB: number, totalGiB: number): Pick<NodeProbe, "storageHeadroom"> => ({
  storageHeadroom: {
    device: "1",
    availableBytes: freeGiB * GiB,
    totalBytes: totalGiB * GiB,
    blockBytes: 4096,
    availableFiles: 1,
    totalFiles: 1,
  },
});

const uses = {
  volumeBytes: 130 * GiB,
  largestVolumes: [],
  buildCacheBytes: 14 * GiB,
  imageBytes: 18 * GiB,
  backupBytes: 3 * GiB,
};

describe("storage headroom", () => {
  it("says how much more must be free, rounded up", () => {
    const check = storageHeadroom(disk(30.9, 345.9), uses);
    assert.strictEqual(check.status, "report");
    assert.strictEqual(check.found, "Free 3.7 GiB to get back to 10%");
    assert.strictEqual(check.storage?.neededBytes, Math.ceil(34.59 * GiB) - 30.9 * GiB);
  });

  it("names the reserve where that is more than 10% of the disk", () => {
    assert.strictEqual(
      storageHeadroom(disk(0.125, 2)).found,
      "Free 128 MiB to get back to 256 MiB",
    );
  });

  it("needs nothing more once 10% is free", () => {
    const check = storageHeadroom(disk(10, 100), uses);
    assert.deepInclude(check, { status: "pass", fix: null });
    assert.strictEqual(check.found, "10 GiB free of 100 GiB");
  });

  it("counts the rest as other files, only once everything else is known", () => {
    const other = storageHeadroom(disk(30, 346), uses).storage?.otherBytes;
    assert.strictEqual(other, (346 - 30 - 130 - 14 - 18 - 3) * GiB);
    for (const unknown of ["volumeBytes", "buildCacheBytes", "imageBytes", "backupBytes"]) {
      const partly = storageHeadroom(disk(30, 346), { ...uses, [unknown]: null });
      assert.isNull(partly.storage?.otherBytes, unknown);
    }
    assert.strictEqual(storageHeadroom(disk(5, 100), uses).storage?.otherBytes, 0);
  });

  it("asks for the directory when the disk could not be read", () => {
    const check = storageHeadroom(disk(0, 0));
    assert.strictEqual(check.status, "degraded");
    assert.include(stepsOf(check), "volumes directory");
    assert.isUndefined(check.storage);
  });
});

const state = (sent: Partial<State>): State => ({
  checkedAt: 0,
  copies: 0,
  newest: null,
  problem: null,
  ...sent,
});

describe("checks of the host", () => {
  it("tells a missing AppArmor from one whose profiles cannot be loaded", () => {
    const of = (kind: "apparmor" | "none", applied: "apparmor" | "none") =>
      lsm({ lsm: { kind, detail: "" } }, { lsm: applied });
    assert.strictEqual(of("apparmor", "apparmor").status, "pass");
    assert.include(stepsOf(of("apparmor", "none")), "mount -t securityfs");
    assert.include(stepsOf(of("none", "none")), "Install and enable AppArmor");
  });

  it("takes a VPN's two halves of every address for a default route, but not its subnets", () => {
    const check = (...routes: ReadonlyArray<readonly [device: string, destination: string]>) =>
      addressPool(
        AddressPool.DEFAULT,
        { routes: routes.map(([device, destination]) => ({ device, destination })) },
        "test",
        "alloco",
      );
    const low = ["tun0", "0.0.0.0/1"] as const;
    const high = ["tun0", "128.0.0.0/1"] as const;
    assert.strictEqual(check(low, high).status, "pass");
    const subnet = check(low, high, ["tun0", "10.42.8.0/24"]);
    assert.strictEqual(subnet.found, "10.42.0.0/16 overlaps 10.42.8.0/24 on tun0");
    assert.include(stepsOf(subnet), "--address-pool 10.43.0.0/16");
    assert.strictEqual(check(low, ["tun1", "128.0.0.0/1"]).status, "degraded");
  });

  it("passes ports that alloco's own serving gateway took, not anyone's", () => {
    const taken = { portsFree: { http: false, https: true } };
    assert.strictEqual(gatewayPorts(taken, DEFAULT, true).status, "pass");
    assert.strictEqual(gatewayPorts(taken, DEFAULT, false).status, "degraded");
    const free = { portsFree: { http: true, https: true } };
    assert.strictEqual(gatewayPorts(free, DEFAULT, false).status, "pass");
  });

  it("says whether disk limits wait for the seccomp probe, or only stop servers", () => {
    const xfs = { projectQuota: { supported: true, fsType: "xfs", detail: "xfs with pquota" } };
    const silent = { outcome: "inconclusive", found: "no answer" } as const;
    const waiting = projectQuotas(xfs, Option.none(), silent);
    assert.strictEqual(waiting.found, "xfs with pquota, but no answer");
    assert.include(waiting.effect, "fails until the probe answers");
    const refused = projectQuotas(xfs, Option.some(false), silent);
    assert.include(refused.effect, "Alloco measures disk use instead");
    assert.strictEqual(projectQuotas(xfs, Option.some(true), silent).status, "pass");
  });
});

describe("off-site copies", () => {
  it("degrades on a failed upload, and once the newest copy is over two days old", () => {
    const day = 24 * 60 * 60 * 1000;
    const newest = {
      id: Ids.SystemBackupId.make("sbk_00000000000000000000000001"),
      kind: "manual",
      createdAt: 0,
      sizeBytes: 1,
      sha256: "",
      object: "",
    } as const;
    const statusOf = (sent: Partial<State> | null, now = 0) =>
      offsiteBackup(true, sent === null ? null : state(sent), now).status;
    assert.strictEqual(offsiteBackup(false, null, 0).status, "report");
    assert.strictEqual(statusOf(null), "report");
    assert.strictEqual(statusOf({ newest }, 2 * day), "pass");
    assert.strictEqual(statusOf({ newest }, 2 * day + 1), "degraded");
    assert.strictEqual(statusOf({ newest, problem: { since: 0, detail: "" } }), "degraded");
  });
});

describe("the last update", () => {
  const done = {
    updateId: "u-test",
    updatedAt: Date.UTC(2026, 11, 4, 5, 0, 0),
    kind: "update",
    stage: "done",
    next: "none",
    to: { version: "0.0.1" },
    failure: null,
  } as const;

  it("passes one that is done, says why one rolled back, and calls a restart a restart", () => {
    assert.strictEqual(lastUpdate(done, "alloco").status, "pass");
    const failure = "0.0.90 is not ready: after 60s, store: never ready";
    const back = { ...done, stage: "rolled_back", to: { version: "0.0.90" }, failure } as const;
    const check = lastUpdate(back, "alloco");
    assert.strictEqual(check.status, "report");
    assert.include(
      check.found,
      `The update to 0.0.90 rolled back at 2026-12-04T05:00:00.000Z: ${failure}`,
    );
    const restart = lastUpdate({ ...back, kind: "restart" }, "alloco");
    assert.strictEqual(restart.title, "The last restart was rolled back");
    assert.notInclude(restart.effect, "release");
  });
});
