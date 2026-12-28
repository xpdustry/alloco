import { Ids } from "@alloco/contract";
import { assert, it } from "@effect/vitest";

import { Backup, Restore } from "./BackupMachines.ts";

it.each(["fetching", "fetched"] as const)(
  "a failure while %s leaves the volume unchanged",
  (phase) => {
    const move = Restore.decide({ _tag: phase }, { _tag: "Failed", unchanged: false, attempt: 1 });
    assert.deepInclude(move, { _tag: "Moved", next: { _tag: "refused" } });
  },
);

const writing = { _tag: "writing", attempt: 1 } as const;

it("a second worker cannot overwrite the first worker's write marker", () => {
  const first = Restore.decide({ _tag: "fetched" }, { _tag: "Created", attempt: 1 });
  assert.deepInclude(first, { _tag: "Moved", next: writing });
  const retry = Restore.decide(writing, { _tag: "Created", attempt: 2 });
  assert.strictEqual(retry._tag, "Stayed");
});

it.each([
  {
    name: "the first worker refused",
    event: { _tag: "Failed", unchanged: true, attempt: 1 },
    expected: { _tag: "fetched" },
  },
  {
    name: "a retry refused",
    event: { _tag: "Failed", unchanged: true, attempt: 2 },
    expected: writing,
  },
  {
    name: "the worker may have changed files",
    event: { _tag: "Failed", unchanged: false, attempt: 1 },
    expected: writing,
  },
  {
    name: "the outcome is unknown",
    event: { _tag: "Unknown", why: "worker unavailable" },
    expected: writing,
  },
  { name: "the volume was verified", event: { _tag: "Verified" }, expected: { _tag: "replaced" } },
] as const)("records $expected._tag when $name", ({ event, expected }) => {
  const move = Restore.decide(writing, event);
  assert.deepStrictEqual(move._tag === "Moved" ? move.next : writing, expected);
});

it.each([
  { pauses: false, running: false, saveAgain: false },
  { pauses: false, running: true, saveAgain: true },
  { pauses: true, running: false, saveAgain: true },
  { pauses: true, running: true, saveAgain: true },
])(
  "checks for paused writers before resuming a copy (paused: $pauses, running: $running)",
  ({ pauses, running, saveAgain }) => {
    const measured = {
      pauses,
      unsaved: [],
      heldBytes: null,
      tarBytes: 1,
      exclude: [],
      leaveOut: [],
      managedFiles: false,
    };
    const move = Backup.decide({ _tag: "measured", measured }, { _tag: "Surveyed", running });
    if (saveAgain)
      assert.deepInclude(move, { _tag: "Moved", next: { _tag: "saving", unsaved: [] } });
    else assert.strictEqual(move._tag, "Stayed");
  },
);

it.each([
  { local: false, retry: false, expected: "checking" },
  { local: true, retry: false, expected: "packing" },
  { local: false, retry: true, expected: "packing" },
  { local: true, retry: true, expected: "packing" },
] as const)(
  "only checks scratch before the first remote upload (local: $local, retry: $retry)",
  ({ local, retry, expected }) => {
    const copied = {
      _tag: "copied",
      source: {
        id: Ids.VolumeId.make("vol_00000000000000000000000001"),
        projectId: Ids.ProjectId.make("prj_00000000000000000000000001"),
        organisationId: Ids.OrgId.make("org_00000000000000000000000001"),
        name: "data",
        managedFiles: false,
        seq: 1,
        capturedAt: 0,
        snapshot: { tarBytes: 1, heldBytes: 1, workerImage: "worker" },
      },
    } as const;
    const move = Backup.decide(copied, { _tag: "Inspect", phase: null, local, retry });
    assert.deepInclude(move, { _tag: "Moved", next: { _tag: expected } });
    for (const phase of ["packed", "done"] as const) {
      const resume = Backup.decide(copied, { _tag: "Inspect", phase, local, retry });
      assert.deepInclude(resume, { _tag: "Moved", next: { _tag: phase } });
    }
  },
);

it.each([
  { scratch: "Present", expected: "packing" },
  { scratch: "Missing", expected: "streaming" },
] as const)("only streams into fresh scratch (archive: $scratch)", ({ scratch, expected }) => {
  const move = Backup.decide({ _tag: "checking" }, { _tag: scratch });
  assert.deepInclude(move, { _tag: "Moved", next: { _tag: expected } });
});
