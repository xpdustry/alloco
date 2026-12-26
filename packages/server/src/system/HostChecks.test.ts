import type { NodeProbe } from "@alloco/runtime/host/HostResults.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import * as AddressPool from "#catalog/AddressPool.ts";

import { addressPool, storageHeadroom } from "./HostChecks.ts";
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

describe("address pool", () => {
  it("names a free pool past every network the host or a project uses", () => {
    const own = { projectSubnets: ["10.42.1.0/24", "10.44.3.0/24"], buildsBridge: "br-builds" };
    const routes = [
      { device: "eth0", destination: "0.0.0.0/0" },
      { device: "wg0", destination: "10.42.0.0/15" },
    ];
    const check = addressPool(AddressPool.DEFAULT, routes, own, "'/opt/my edge/bin/alloco'");
    assert.deepInclude(check.fix ?? [], {
      command: "'/opt/my edge/bin/alloco' install --reconfigure --address-pool 10.45.0.0/16",
    });
  });

  it("finds a pool outside 10.0.0.0/8, or none", () => {
    const free = (used: ReadonlyArray<string>) =>
      Option.getOrNull(Option.map(AddressPool.firstFree(used), AddressPool.format));
    assert.strictEqual(free([]), "10.42.0.0/16");
    assert.strictEqual(free(["10.0.0.0/8", "172.16.0.0/16"]), "172.17.0.0/16");
    assert.strictEqual(free(["10.0.0.0/8", "172.16.0.0/12"]), "192.168.0.0/16");
    assert.isNull(free(["10.0.0.0/8", "172.16.0.0/12", "192.168.1.0/24"]));
  });
});
