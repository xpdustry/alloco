import { Access, Backups, Ids, Runtime } from "@alloco/contract";
import { layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { TestNode } from "../api/TestNode.ts";
import { PanelTest, pass } from "../api/TestPanel.ts";
import { backupWith } from "../backups/TestBackups.ts";
import { answerOperation, AT, operationWith } from "../operations/TestOperations.ts";
import {
  button,
  configuredUnit,
  dialog,
  replyJson,
  replyWith,
  serveVolumes,
  stageOf,
  testConfig,
  testMount,
  testProject,
  testVolume,
  words,
} from "../unit-sections/TestUnitSections.ts";
import { VolumesPanel } from "./VolumesPanel.ts";

const Stage = stageOf((h, unitId) => [
  VolumesPanel(h, {
    props: { orgId: testProject.organisationId, projectId: testProject.id, unitId },
  }),
]);

const unit = configuredUnit({ config: { ...testConfig, mounts: [testMount()] } });
const safety = backupWith({ kind: "safety", createdAt: AT });
const restore = operationWith({ kind: "volume.restore", state: "cancelled", finishedAt: AT });

type Incomplete = NonNullable<Runtime.Volume["incomplete"]>;

const HALF: Incomplete = {
  operation: restore.id,
  kind: "restore",
  source: Ids.BackupId.make("bak_4rjwbb"),
  since: 0,
  safety: safety.id,
  available: true,
};

const opened = Effect.fn("opened")(function* (
  incomplete: Partial<Incomplete> = {},
  operation: Runtime.Operation = restore,
) {
  const node = yield* TestNode;
  const volume = testVolume({
    incomplete: { ...HALF, ...incomplete },
    mounters: [{ unitId: unit.id, unitName: "survival", target: "/data", readOnly: false }],
  });
  yield* serveVolumes(unit, [volume]);
  yield* answerOperation(operation);
  yield* node.answer(
    `GET /v1/projects/${testProject.id}/backups`,
    replyWith(Backups.BackupList, { cursor: "boot:1", backups: [safety] }),
  );
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Stage, { unitId: unit.id });
    yield* pass(300);
    return play;
  });
});

const RESTORE = button("Restore the safety backup");
const KEEP = button("Keep the files as they are");

layer(PanelTest, { buildPerTest: true })("HalfRestored", (it) => {
  it.effect("offers the safety backup, and says that restoring keeps no copy", () =>
    Effect.gen(function* () {
      const play = yield* yield* opened();
      yield* play.expect(words("A restore stopped halfway")).toHaveCount(1);
      yield* play.expect(words("survival stays stopped and backups are paused.")).toHaveCount(1);
      yield* play.expect(Locator.text(/bak_|op_|UTC/u)).toBeAbsent();
      yield* play.click(RESTORE);
      yield* pass(100);
      yield* play.expect(words("Restore world?")).toHaveCount(1);
      yield* play.expect(Locator.text(/alloco keeps no copy of those/u)).toHaveCount(1);
    }),
  );

  it.effect("shows the command only to someone who asks to keep the files", () =>
    Effect.gen(function* () {
      const play = yield* yield* opened();
      const command = words(`alloco volume accept-files ${testVolume().id}`);
      yield* play.expect(command).toBeAbsent();
      yield* play.click(KEEP);
      yield* pass(100);
      yield* play.expect(dialog).toHaveCount(1);
      yield* play.expect(command).toHaveCount(1);
    }),
  );

  it.effect("says nothing while the restore still runs", () =>
    Effect.gen(function* () {
      const play = yield* yield* opened({}, { ...restore, state: "running", finishedAt: null });
      yield* play.expect(words("A restore stopped halfway")).toBeAbsent();
      yield* play.expect(RESTORE).toBeAbsent();
    }),
  );

  it.effect("leads to the operation that still holds the volume", () =>
    Effect.gen(function* () {
      const waiting = { ...restore, state: "needs_attention", finishedAt: null } as const;
      const play = yield* yield* opened({}, waiting);
      yield* play
        .expect(words("survival stays stopped until you retry or abandon the restore."))
        .toHaveCount(1);
      yield* play.expect(RESTORE).toBeAbsent();
      yield* play.expect(KEEP).toBeAbsent();
      yield* play.click(button("Resolve"));
      yield* pass(100);
      yield* play.expect(button("Abandon")).toHaveCount(1);
    }),
  );

  it.effect.each([
    [safety.id, "The safety backup is missing, so choose another one to restore."],
    [null, "There is no backup from before the restore, so choose another one to restore."],
  ] as const)("leads to the other backups without a safety backup (%s)", ([id, said]) =>
    Effect.gen(function* () {
      const play = yield* yield* opened({ safety: id, available: false });
      yield* play.expect(words(said)).toHaveCount(1);
      yield* play.expect(RESTORE).toBeAbsent();
      yield* play.expect(HtmlLocator.role("link", { name: "Open Backups" })).toHaveCount(1);
    }),
  );

  it.effect("names a reinstall", () =>
    Effect.gen(function* () {
      const play = yield* yield* opened(
        { kind: "install", source: null },
        { ...restore, kind: "unit.reinstall" },
      );
      yield* play.expect(words("A reinstall stopped halfway")).toHaveCount(1);
      yield* play.expect(RESTORE).toHaveCount(1);
    }),
  );

  it.effect("offers no steps for a restore from before they were recorded", () =>
    Effect.gen(function* () {
      const play = yield* yield* opened({ operation: null, source: null, since: null });
      yield* play.expect(words("A restore stopped halfway")).toHaveCount(1);
      yield* play.expect(RESTORE).toHaveCount(1);
      yield* play.expect(button("View steps")).toBeAbsent();
    }),
  );

  it.effect("offers nothing to someone who may not restore", () =>
    Effect.gen(function* () {
      const loading = yield* opened();
      const denied: Access.CapabilityDecision = {
        status: "deny",
        reason: "Permission denied.",
        missing: [],
        extendUrl: null,
      };
      const node = yield* TestNode;
      yield* node.answer(
        "POST /v1/checks",
        replyJson({ cursor: "boot:1", decisions: Array.from({ length: 24 }, () => denied) }),
      );
      const play = yield* loading;
      yield* play
        .expect(
          words(
            "The files from before the restore are safe, but you do not have permission to restore them.",
          ),
        )
        .toHaveCount(1);
      yield* play.expect(RESTORE).toBeAbsent();
      yield* play.expect(KEEP).toBeAbsent();
    }),
  );
});
