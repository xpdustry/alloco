import { type Catalog, Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";

import { stepsOf } from "#system/TestHealth.ts";

import { scheduledBackups, unprotectedVolumes } from "./BackupHealth.ts";

const volume = (name: string): Catalog.HealthVolume => ({
  id: Ids.VolumeId.make("vol_3rjwbb"),
  name,
  projectId: Ids.ProjectId.make("prj_3rjwbb"),
  projectName: "Games",
  organisationId: Ids.OrgId.make("org_3rjwbb"),
  servers: [],
});

const world = volume("world");
const uploads = volume("uploads");

const scheduled = (
  failed: ReadonlyArray<Catalog.HealthVolume>,
  unscheduled: ReadonlyArray<Catalog.HealthVolume>,
) => scheduledBackups({ paced: 2, waiting: [], failed, late: [], unscheduled }, 0);

describe("backup health", () => {
  it("explains only the backup problems it found", () => {
    const late = scheduled([world], []);
    assert.deepInclude(late, {
      title: "Backups are late",
      found: "No recent scheduled backup of world.",
    });
    assert.match(stepsOf(late), /^Open the failed backup[^.]*\. Check the destination[^.]*\.$/u);

    const never = scheduled([], [world, uploads]);
    assert.deepInclude(never, {
      title: "Backups never run",
      found: "No recent scheduled backup of world, uploads.",
    });
    assert.match(stepsOf(never), /^Choose a policy with a schedule/u);

    const both = scheduled([world, uploads, world, world, world], [uploads]);
    assert.strictEqual(both.title, "Backups are late");
    assert.include(both.found, "world, uploads, world and 3 more");
    assert.lengthOf(both.volumes ?? [], 6);
  });

  it("counts the volumes without a backup choice", () => {
    const titleOf = (volumes: ReadonlyArray<Catalog.HealthVolume>) =>
      unprotectedVolumes(volumes, 0).title;
    assert.strictEqual(titleOf([world]), "1 volume has no automatic backups");
    assert.strictEqual(titleOf([world, uploads]), "2 volumes have no automatic backups");
    assert.notInclude(titleOf([]), "no backups");
  });
});
