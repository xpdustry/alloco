import { Access, Backups, Ids, Runtime } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { refusal, TestNode } from "../api/TestNode.ts";
import { PanelTest, pass } from "../api/TestPanel.ts";
import { backupWith } from "../backups/TestBackups.ts";
import { answerOperation, AT, json, operationWith } from "../operations/TestOperations.ts";
import {
  button,
  configuredUnit,
  replyJson,
  replyWith,
  serveVolumes,
  stageOf,
  testConfig,
  testMount,
  testProject,
  testVolume,
  toast,
  words,
} from "../server/settings/TestUnitSections.ts";
import { VolumesPanel } from "./VolumesPanel.ts";

const Stage = stageOf((h, unitId) => [
  VolumesPanel(h, {
    props: { orgId: testProject.organisationId, projectId: testProject.id, unitId },
  }),
]);

const unit = configuredUnit({ config: { ...testConfig, mounts: [testMount()] } });
const safety = backupWith({ kind: "safety", createdAt: AT });
const restore = operationWith({ kind: "volume.restore", state: "cancelled", finishedAt: AT });

const attention: Runtime.OperationMachine = {
  phase: "attention",
  next: "recover",
  recovery: ["retry", "abandon"],
  history: [{ phase: "attention", event: "Attention", at: AT }],
  truncated: false,
};

type Incomplete = NonNullable<Runtime.Volume["incomplete"]>;

const MOUNTERS = [{ unitId: unit.id, unitName: "survival", target: "/data", readOnly: false }];
const ACCEPT = `/api/volumes/${testVolume().id}/accept-files`;

const HALF: Incomplete = {
  operation: restore.id,
  held: false,
  safety: safety.id,
  available: true,
};

const LATER = Ids.OperationId.make("op_4rjwbb");
const LATER_SAFETY = Ids.BackupId.make("bak_4rjwbb");
const MOVED = "The volume changed meanwhile";

const denied: Access.CapabilityDecision = {
  status: "deny",
  reason: "Permission denied.",
  missing: [],
  extendUrl: null,
};

const denyAll = Effect.flatMap(TestNode, ({ answer }) =>
  answer(
    "POST /api/checks",
    replyJson({ cursor: "boot:1", decisions: Array.from({ length: 24 }, () => denied) }),
  ),
);

/** Someone else changes the volume while this page stays open. */
const moveOn = Effect.fn("moveOn")(function* (rest: Partial<Runtime.Volume>) {
  const node = yield* TestNode;
  yield* node.answer(
    `GET /api/projects/${testProject.id}/volumes`,
    replyWith(Runtime.VolumeList, {
      cursor: "boot:9",
      volumes: [testVolume({ mounters: MOUNTERS, ...rest })],
    }),
  );
  yield* node.changedOnNode("volume");
  yield* pass(300);
});

const previewed = Effect.fn("previewed")(function* (
  revision: number,
  incomplete: Incomplete,
  cursor = "boot:1",
) {
  const node = yield* TestNode;
  yield* node.answer(
    `GET ${ACCEPT}`,
    replyWith(Runtime.VolumeSnapshot, {
      cursor,
      volume: testVolume({ revision, incomplete }),
    }),
  );
});

const serve = Effect.fn("serve")(function* (
  incomplete: Partial<Incomplete> = {},
  operation: Runtime.Operation = restore,
) {
  const node = yield* TestNode;
  const held = operation.finishedAt === null;
  const volume = testVolume({
    incomplete: { ...HALF, held, ...incomplete },
    mounters: MOUNTERS,
  });
  yield* serveVolumes(unit, [volume]);
  yield* answerOperation(operation);
  yield* node.answer(
    `GET /api/projects/${testProject.id}/backups`,
    replyWith(Backups.BackupList, { cursor: "boot:1", backups: [safety] }),
  );
});

const shown = Effect.gen(function* () {
  const play = yield* HtmlPlay.make(Stage, { unitId: unit.id });
  yield* pass(300);
  return play;
});

const opened = (...half: Parameters<typeof serve>) => Effect.andThen(serve(...half), shown);

const RESTORE = button("Restore the safety backup");
const KEEP = button("Keep the files as they are");

layer(PanelTest, { buildPerTest: true })("HalfRestored", (it) => {
  it.effect("offers the safety backup, and says that restoring keeps no copy", () =>
    Effect.gen(function* () {
      const play = yield* opened();
      yield* play.expect(words("A restore stopped halfway")).toHaveCount(1);
      yield* play
        .expect(words("The server survival stays stopped and backups are paused."))
        .toHaveCount(1);
      yield* play.expect(Locator.text(/bak_|op_|UTC/u)).toBeAbsent();
      yield* play.click(RESTORE);
      yield* pass(100);
      yield* play.expect(words("Restore world?")).toHaveCount(1);
      yield* play.expect(Locator.text(/Alloco keeps no copy of those/u)).toHaveCount(1);
    }),
  );

  it.effect("keeps the files at the revision that was shown, after saying what that means", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* serve();
      const path = `/api/volumes/${testVolume().id}/accept-files`;
      const seen = testVolume({
        incomplete: { ...HALF, files: 412, safetyAt: 0, starts: ["survival", "map"] },
      });
      yield* node.answer(
        `GET ${path}`,
        replyWith(Runtime.VolumeSnapshot, { cursor: "boot:1", volume: seen }),
      );
      yield* node.answer(`POST ${path}`, replyWith(Runtime.Volume, testVolume({ revision: 10 })));
      const play = yield* shown;
      yield* play.click(KEEP);
      yield* pass(100);
      yield* play.expect(words("412 files are there now")).toHaveCount(1);
      yield* play
        .expect(Locator.text(/Alloco may later delete the safety backup taken/u))
        .toHaveCount(1);
      yield* play.expect(words("The servers survival and map start")).toHaveCount(1);
      yield* play.click(button("Keep the files"));
      yield* pass(100);
      yield* play.expect(toast("Files kept")).toHaveCount(1);
    }),
  );

  it.effect("says nothing while the restore still runs", () =>
    Effect.gen(function* () {
      const play = yield* opened({}, { ...restore, state: "running", finishedAt: null });
      yield* play.expect(words("A restore stopped halfway")).toBeAbsent();
      yield* play.expect(RESTORE).toBeAbsent();
    }),
  );

  it.effect("leads to the operation that still holds the volume", () =>
    Effect.gen(function* () {
      const waiting = {
        ...restore,
        state: "needs_attention",
        machine: attention,
        finishedAt: null,
      } as const;
      const play = yield* opened({}, waiting);
      yield* play
        .expect(words("The server survival stays stopped until you finish the restore."))
        .toHaveCount(1);
      yield* play.expect(RESTORE).toBeAbsent();
      yield* play.expect(KEEP).toBeAbsent();
      yield* play.click(button("Finish the restore"));
      yield* pass(100);
      yield* play.expect(button("Abandon")).toHaveCount(1);
    }),
  );

  it.effect("offers cleanup alone after a restore can no longer be retried", () =>
    Effect.gen(function* () {
      const play = yield* opened(
        {},
        {
          ...restore,
          state: "needs_attention",
          finishedAt: null,
          machine: {
            ...attention,
            phase: "blocked",
            next: "cleanup",
            recovery: ["abandon"],
            history: [...attention.history, { phase: "blocked", event: "Blocked", at: AT }],
          },
        },
      );
      yield* play.click(button("Finish the restore"));
      yield* pass(100);
      yield* play.expect(button("Retry")).toBeAbsent();
      yield* play
        .expect(words("Cleanup paused. Resuming it won’t run the operation again."))
        .toHaveCount(1);
      yield* play.expect(HtmlLocator.role("list", { name: "Operation activity" })).toBeAbsent();
      yield* play.click(button("Resume cleanup"));
      yield* pass(100);
      yield* play.expect(words("Resume cleanup?")).toHaveCount(1);
    }),
  );

  it.effect.each([
    [safety.id, "The safety backup is missing, so choose another one to restore."],
    [null, "There is no backup from before the restore, so choose another one to restore."],
  ] as const)("leads to the other backups without a safety backup (%s)", ([id, said]) =>
    Effect.gen(function* () {
      const play = yield* opened({ safety: id, available: false });
      yield* play.expect(words(said)).toHaveCount(1);
      yield* play.expect(RESTORE).toBeAbsent();
      yield* play.expect(HtmlLocator.role("link", { name: "Open Backups" })).toHaveCount(1);
    }),
  );

  it.effect("offers no steps for a restore from before they were recorded", () =>
    Effect.gen(function* () {
      const play = yield* opened({ operation: null });
      yield* play.expect(words("A restore stopped halfway")).toHaveCount(1);
      yield* play.expect(RESTORE).toHaveCount(1);
      yield* play.expect(button("View steps")).toBeAbsent();
    }),
  );

  it.effect("offers nothing to someone who may not restore", () =>
    Effect.gen(function* () {
      yield* serve();
      yield* denyAll;
      const play = yield* shown;
      yield* play
        .expect(
          words(
            "The files from before the restore are safe. Ask someone who can restore this volume.",
          ),
        )
        .toHaveCount(1);
      yield* play.expect(RESTORE).toBeAbsent();
      yield* play.expect(KEEP).toBeAbsent();
    }),
  );

  it.effect("never keeps files that nobody looked at", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* serve();
      const { revision } = testVolume();
      yield* previewed(revision, { ...HALF, files: 412 });
      const play = yield* shown;
      yield* play.click(KEEP);
      yield* pass(100);
      yield* play.expect(words("412 files are there now")).toHaveCount(1);
      const next = { ...HALF, operation: LATER };
      yield* answerOperation({ ...restore, id: LATER });
      yield* previewed(revision + 1, { ...next, files: 1 }, "boot:9");
      yield* moveOn({ revision: revision + 1, incomplete: next });
      yield* play.expect(button("Keep the files")).toBeAbsent();
      yield* play.expect(toast(MOVED)).toHaveCount(1);
      const kept = yield* node.bodiesOf(`POST ${ACCEPT}`);
      assert.deepStrictEqual(kept, []);
      yield* play.click(KEEP);
      yield* pass(100);
      yield* play.expect(words("1 file is there now")).toHaveCount(1);
    }),
  );

  it.effect("closes the restore of a safety backup once another restore took a new one", () =>
    Effect.gen(function* () {
      const play = yield* opened();
      yield* play.click(RESTORE);
      yield* pass(100);
      yield* play.expect(words("Restore world?")).toHaveCount(1);
      yield* answerOperation({ ...restore, id: LATER });
      yield* moveOn({
        revision: testVolume().revision + 1,
        incomplete: { ...HALF, operation: LATER, safety: LATER_SAFETY },
      });
      yield* play.expect(words("Restore world?")).toBeAbsent();
      yield* play.expect(toast(MOVED)).toHaveCount(1);
    }),
  );

  it.effect("goes on showing a restore that was sent", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* serve();
      const sent = operationWith({ id: LATER, kind: "volume.restore" });
      const path = `POST /api/backups/${safety.id}/restore`;
      const accepted = yield* json(Backups.OperationAccepted, { operationId: LATER });
      yield* node.answer(path, Effect.succeed({ ...accepted, status: 202 }));
      yield* answerOperation(sent);
      const play = yield* shown;
      yield* play.click(RESTORE);
      yield* pass(100);
      yield* play.click(button("Restore"));
      yield* pass(100);
      yield* moveOn({
        revision: testVolume().revision + 1,
        incomplete: { ...HALF, operation: LATER },
      });
      yield* play.expect(Locator.text(/^Restoring backup from/u)).toHaveCount(1);
      yield* play.expect(toast(MOVED)).toBeAbsent();
    }),
  );

  it.effect("does not call the files safe once the archive is gone", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* serve();
      yield* node.answer(
        `GET /api/projects/${testProject.id}/backups`,
        replyWith(Backups.BackupList, {
          cursor: "boot:1",
          backups: [{ ...safety, state: "missing" }],
        }),
      );
      const play = yield* shown;
      yield* play.expect(Locator.text(/are safe/u)).toBeAbsent();
      yield* play.expect(RESTORE).toBeAbsent();
      yield* play.expect(HtmlLocator.role("link", { name: "Open Backups" })).toHaveCount(1);
    }),
  );

  it.effect("sends someone who may not restore to who may", () =>
    Effect.gen(function* () {
      const waiting = {
        ...restore,
        volumeId: testVolume().id,
        state: "needs_attention",
        machine: attention,
        finishedAt: null,
      } as const;
      yield* serve({}, waiting);
      yield* denyAll;
      const play = yield* shown;
      yield* play
        .expect(words("Ask someone who can restore this volume to finish the restore."))
        .toHaveCount(1);
      yield* play.expect(button("Finish the restore")).toBeAbsent();
      yield* play.click(button("View steps"));
      yield* pass(100);
      yield* play
        .expect(words("Ask someone who can restore this volume to retry or abandon this."))
        .toHaveCount(1);
      yield* play.expect(button("Retry")).toBeAbsent();
      yield* play.expect(button("Abandon")).toBeAbsent();
    }),
  );

  it.effect.each([true, false])(
    "asks for help with a restore it may not read only while that holds the volume (%s)",
    (held) =>
      Effect.gen(function* () {
        const node = yield* TestNode;
        yield* serve({ held });
        yield* node.answer(
          `GET /api/operations/${restore.id}`,
          Effect.succeed(refusal(404, "Not found")),
        );
        const play = yield* shown;
        const actions = held ? 0 : 1;
        yield* play
          .expect(words("Ask someone who can see the project's activity to finish it."))
          .toHaveCount(1 - actions);
        yield* play.expect(RESTORE).toHaveCount(actions);
        yield* play.expect(KEEP).toHaveCount(actions);
      }),
  );
});
