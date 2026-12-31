import { Access, Backups, Catalog, Events, Ids, Runtime, SessionEndpoints } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { testMe } from "../access/TestAccount.ts";
import { refusal, TestNode } from "../api/TestNode.ts";
import { followsEvents, PanelLive, PanelTest, pass } from "../api/TestPanel.ts";
import { accessLayer } from "../operations/accessChecks.ts";
import { operationsLayer } from "../operations/operationsApi.ts";
import { answerOperation, AT, json, operationWith } from "../operations/TestOperations.ts";
import { LOST_ANSWER } from "../ui/problem.ts";
import { Toaster } from "../ui/toasts.ts";
import { Viewport } from "../ui/Viewport.ts";
import { ArchiveTransport, archiveUploadLayer, UploadStep } from "./archiveUpload.ts";
import { BackupPoliciesTab } from "./BackupPoliciesTab.ts";
import { backupRecordsLayer } from "./backupsApi.ts";
import { BackupsScreen } from "./BackupsScreen.ts";
import { ImportArchiveDialog } from "./ImportArchiveDialog.ts";
import { backupWith, ORG, policyWith, PROJECT, volumeWith } from "./TestBackups.ts";
import { VolumeBackupsPanel } from "./VolumeBackupsPanel.ts";

class Wire extends Context.Service<Wire, Queue.Queue<UploadStep>>()("test/Wire") {
  static readonly layer = Layer.effect(Wire, Queue.unbounded<UploadStep>());
}

const transport = Layer.effect(
  ArchiveTransport,
  Effect.map(Wire, (wire) => ({
    send: () => Stream.fromQueue(wire).pipe(Stream.takeUntil((step) => step._tag === "Stored")),
  })),
);

const live = Layer.provideMerge(
  Layer.mergeAll(
    backupRecordsLayer,
    archiveUploadLayer.pipe(Layer.provide(transport)),
    operationsLayer,
    accessLayer,
  ),
  PanelLive,
);

const used = volumeWith({
  allocation: { id: Ids.AllocationId.make("val_7rjwbb"), quota: "hard", createdAt: AT },
  mounters: [
    {
      unitId: Ids.UnitId.make("unt_3rjwbb"),
      unitName: "survival",
      target: "/data",
      readOnly: false,
    },
  ],
});

const half = volumeWith({
  id: Ids.VolumeId.make("vol_4rjwbb"),
  name: "world-copy",
  allocation: used.allocation,
  incomplete: { operation: null, held: false, safety: null, available: false },
});

const Stage = Html.component({
  name: "Stage",
  props: Schema.Struct({ into: Schema.optionalKey(Ids.VolumeId) }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
})
  .make({
    init: () => ({}),
    update: {},
    subscriptions: () => [followsEvents],
    view: (h) =>
      Viewport(h, {
        props: { initial: "desktop" },
        view: () =>
          Toaster(h, [
            VolumeBackupsPanel(h, {
              key: "backups",
              props: {
                organisationId: ORG,
                projectId: PROJECT,
                unitId: null,
                into: h.props.into ?? null,
              },
            }),
            BackupPoliciesTab(h, { key: "policies", props: { organisationId: ORG } }),
          ]),
      }),
  })
  .pipe(Component.provide(live));

const ImportStage = Html.component({
  name: "ImportStage",
  props: Schema.Struct({ volume: Schema.optionalKey(Runtime.Volume) }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
})
  .make({
    init: () => ({}),
    update: {},
    view: (h) =>
      Viewport(h, {
        props: { initial: "desktop" },
        view: () =>
          Toaster(h, [
            ImportArchiveDialog(h, {
              key: "import",
              props: { open: true, volume: h.props.volume ?? used },
            }),
          ]),
      }),
  })
  .pipe(Component.provide(live));

const ScreenStage = Html.component({
  name: "ScreenStage",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
})
  .make({
    init: () => ({}),
    update: {},
    view: (h) =>
      Viewport(h, {
        props: { initial: "desktop" },
        view: () => Toaster(h, [BackupsScreen(h, { key: "screen", props: { search: "" } })]),
      }),
  })
  .pipe(Component.provide(live));

const button = (name: string | RegExp) => HtmlLocator.role("button", { name });
const field = (name: string | RegExp) => HtmlLocator.role("textbox", { name });

const RESTORE = "POST /api/backups/bak_3rjwbb/restore";
const BACKUPS = `GET /api/projects/${PROJECT}/backups`;
const POLICIES = `/api/orgs/${ORG}/backup-policies`;
const operation = operationWith({ kind: "volume.restore" });

const backupStarted: Events.CommittedEvent = {
  type: "backup.changed",
  id: Events.formatCursor("boot", 5),
  at: AT,
  scope: `project:${PROJECT}`,
  resourceId: Ids.BackupId.make("bak_4rjwbb"),
  revision: null,
  data: { state: "running", sizeBytes: null },
};

const served = Effect.gen(function* () {
  const node = yield* TestNode;
  yield* node.answer("GET /api/me", Effect.succeed(refusal(403, "Hidden")));
  const allow = { status: "allow", reason: null, missing: [], extendUrl: null } as const;
  yield* node.answer(
    "POST /api/checks",
    json(Access.CheckResult, {
      cursor: "boot:1",
      decisions: Array.from({ length: 12 }, () => allow),
    }),
  );
  yield* node.answer(
    BACKUPS,
    json(Backups.BackupList, { cursor: "boot:1", backups: [backupWith()] }),
  );
  yield* node.answer(
    `GET /api/projects/${PROJECT}/volumes`,
    json(Runtime.VolumeList, { cursor: "boot:1", volumes: [used] }),
  );
  yield* node.answer(
    `GET ${POLICIES}`,
    json(Backups.BackupPolicyList, { cursor: "boot:1", policies: [policyWith()] }),
  );
  yield* node.answer(
    RESTORE,
    Effect.map(json(Backups.OperationAccepted, { operationId: operation.id }), ({ body }) => ({
      status: 202,
      body,
    })),
  );
  yield* answerOperation(operation);
  return node;
});

const signedIn = Effect.tap(served, (node) => node.answer("GET /api/events", Effect.never));

layer(Layer.provideMerge(PanelTest, Wire.layer), { buildPerTest: true })("Backups", (it) => {
  it.effect("backs up a volume", () =>
    Effect.gen(function* () {
      const node = yield* signedIn;
      const start = `POST /api/volumes/${used.id}/backups`;
      yield* node.answer(
        start,
        Effect.map(
          json(Backups.BackupAccepted, {
            operationId: operation.id,
            backupId: Ids.BackupId.make("bak_4rjwbb"),
          }),
          ({ body }) => ({ status: 202, body }),
        ),
      );
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(60);
      yield* play.click(button("Back up now"));
      yield* pass(40);
      const asked = yield* node.asked;
      assert.include(asked, start);
      yield* play.expect(Locator.text("Backup started")).toHaveCount(1);
    }),
  );

  it.effect("restores a backup", () =>
    Effect.gen(function* () {
      const node = yield* signedIn;
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(60);
      yield* play.click(button(/Backup actions for world/u));
      yield* pass(20);
      yield* play.click(HtmlLocator.role("menuitem", { name: /Restore/u }));
      yield* pass(20);
      yield* play.expect(Locator.text(/takes a safety backup/u)).toHaveCount(1);
      yield* play.click(button("Restore"));
      yield* pass(40);
      const asked = yield* node.asked;
      assert.include(asked, RESTORE);
      yield* play.expect(Locator.text(/Restoring backup from/u)).toHaveCount(1);
      yield* play.expect(HtmlLocator.role("list", { name: "Operation steps" })).toHaveCount(1);
    }),
  );

  it.effect("restores into the volume that needs it, not into the one the backup came from", () =>
    Effect.gen(function* () {
      const node = yield* signedIn;
      yield* node.answer(
        `GET /api/projects/${PROJECT}/volumes`,
        json(Runtime.VolumeList, { cursor: "boot:1", volumes: [used, half] }),
      );
      const play = yield* HtmlPlay.make(Stage, { into: half.id });
      yield* pass(60);
      yield* play.expect(Locator.text("Choose a backup for the volume world-copy")).toHaveCount(1);
      yield* play.click(button(/Backup actions for world/u));
      yield* pass(20);
      yield* play.click(HtmlLocator.role("menuitem", { name: /Restore/u }));
      yield* pass(20);
      yield* play.expect(Locator.text("Restore world-copy?")).toHaveCount(1);
      yield* play.expect(Locator.text("Backup of world")).toHaveCount(1);
      yield* play.expect(Locator.text(/Alloco keeps no copy of those/u)).toHaveCount(1);
      yield* play.click(button("Restore"));
      yield* pass(40);
      const [sent] = yield* node.bodiesOf(RESTORE);
      assert.include(sent ?? "", `"volumeId":"${half.id}"`);
    }),
  );

  it.effect("restores nowhere else once the volume it was sent to repair is whole", () =>
    Effect.gen(function* () {
      const node = yield* signedIn;
      const { incomplete: _, ...whole } = half;
      yield* node.answer(
        `GET /api/projects/${PROJECT}/volumes`,
        json(Runtime.VolumeList, { cursor: "boot:1", volumes: [used, whole] }),
      );
      const play = yield* HtmlPlay.make(Stage, { into: half.id });
      yield* pass(60);
      yield* play
        .expect(Locator.text("The volume world-copy no longer needs a restore"))
        .toHaveCount(1);
      yield* play.click(button(/Backup actions for world/u));
      yield* pass(20);
      yield* play
        .expect(HtmlLocator.role("menuitem", { name: /Restore/u }))
        .toHaveAttribute("aria-disabled", "true");
    }),
  );

  it.effect("restores nothing before it knows the volume", () =>
    Effect.gen(function* () {
      const node = yield* signedIn;
      yield* node.answer(`GET /api/projects/${PROJECT}/volumes`, Effect.never);
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(60);
      yield* play.click(button(/Backup actions for world/u));
      yield* pass(20);
      yield* play.click(HtmlLocator.role("menuitem", { name: /Restore/u }));
      yield* pass(20);
      yield* play.expect(button("Restore")).toBeDisabled();
      yield* play.expect(Locator.text(/backs up any existing data/u)).toBeAbsent();
    }),
  );

  it.effect("says that an import into unfinished files keeps no copy of them", () =>
    Effect.gen(function* () {
      yield* signedIn;
      const play = yield* HtmlPlay.make(ImportStage, { volume: half });
      yield* pass(60);
      yield* play.expect(Locator.text(/Alloco keeps no copy of those/u)).toHaveCount(1);
      yield* play.expect(Locator.text(/safety backup is taken/u)).toBeAbsent();
    }),
  );

  it.effect("uploads an archive with progress, then restores it", () =>
    Effect.gen(function* () {
      const node = yield* signedIn;
      const wire = yield* Wire;
      const play = yield* HtmlPlay.make(ImportStage, {});
      yield* pass(60);
      yield* play.drop(button("Choose archive…"), {
        files: [new File(["x"], "notes.txt")],
      });
      yield* play.expect(Locator.text("Alloco cannot import this file type.")).toHaveCount(1);
      yield* play.drop(button("Choose archive…"), {
        files: [new File(["x".repeat(1000)], "world.zip")],
      });
      yield* pass(10);
      yield* play.expect(Locator.text(/world\.zip/u)).toHaveCount(1);
      yield* play.expect(Locator.text("Alloco cannot import this file type.")).toBeAbsent();
      yield* play.click(button("Replace and import"));
      yield* Queue.offer(wire, UploadStep.Sending({ bytes: 250 }));
      yield* pass(10);
      const bar = HtmlLocator.role("progressbar");
      yield* play.expect(bar).toHaveAttribute("aria-valuenow", "25");
      yield* play.click(button("Cancel upload"));
      yield* pass(10);
      yield* play.expect(bar).toBeAbsent();
      yield* play.click(button("Replace and import"));
      yield* Queue.offer(wire, UploadStep.Sent());
      yield* pass(10);
      yield* play.expect(button("Cancel upload")).toBeDisabled();
      yield* Queue.offer(wire, UploadStep.Stored({ backupId: backupWith().id }));
      yield* pass(40);
      const asked = yield* node.asked;
      assert.include(asked, RESTORE);
      yield* play.expect(Locator.text("Importing into world…")).toHaveCount(1);
    }),
  );

  it.effect("sends to the operation, not to another try, when an import may have started", () =>
    Effect.gen(function* () {
      const node = yield* signedIn;
      yield* node.answer(RESTORE, Effect.succeed({ status: LOST_ANSWER, body: "" }));
      const wire = yield* Wire;
      const play = yield* HtmlPlay.make(ImportStage, {});
      yield* pass(60);
      yield* play.drop(button("Choose archive…"), { files: [new File(["x"], "world.zip")] });
      yield* pass(10);
      yield* play.click(button("Replace and import"));
      yield* Queue.offer(wire, UploadStep.Stored({ backupId: backupWith().id }));
      yield* pass(40);
      yield* play.expect(Locator.text("Import into world may have started")).toHaveCount(1);
      yield* play.expect(HtmlLocator.role("link", { name: "Open activity" })).toHaveCount(1);
      yield* play.expect(button("Try again")).toBeAbsent();
    }),
  );

  it.effect("creates a policy after its name and counts are valid", () =>
    Effect.gen(function* () {
      const node = yield* signedIn;
      const created = policyWith({ id: Ids.BackupPolicyId.make("bpl_4rjwbb"), name: "weekly" });
      yield* node.answer(
        `POST ${POLICIES}`,
        Effect.map(json(Backups.BackupPolicy, created), ({ body }) => ({ status: 201, body })),
      );
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(60);
      yield* play.click(button("New policy"));
      yield* pass(20);
      const submit = button("Create policy");
      yield* play.type(field("Name"), "nightly");
      yield* play.expect(Locator.text("A policy with this name already exists.")).toHaveCount(1);
      yield* play.type(field("Name"), "weekly");
      yield* play.type(field(/Daily/u), "0");
      yield* play.expect(Locator.text("Enter a whole number from 1 to 999.")).toHaveCount(1);
      yield* play.expect(submit).toBeDisabled();
      yield* play.click(button("Remove daily tier"));
      const never = Locator.text(/Add an hourly, daily, weekly or monthly tier so backups run/u);
      yield* play.expect(never).toHaveCount(1);
      yield* play.click(button("Add latest tier"));
      yield* play.expect(never).toHaveCount(1);
      yield* play.expect(submit).toBeDisabled();
      yield* play.click(button("Add weekly tier"));
      yield* play.expect(never).toBeAbsent();
      yield* play.expect(Locator.text("Every week, kept for 4 weeks")).toHaveCount(1);
      yield* play.click(submit);
      yield* pass(40);
      const asked = yield* node.asked;
      assert.include(asked, `POST ${POLICIES}`);
      yield* play.expect(Locator.text("Backup policy created")).toHaveCount(1);
    }),
  );

  it.effect("shows the backups of the first project it can read", () =>
    Effect.gen(function* () {
      const node = yield* signedIn;
      yield* node.answer(
        "GET /api/me",
        json(SessionEndpoints.MeSnapshot, {
          ...testMe(),
          organisations: [
            {
              id: ORG,
              name: "xpdustry",
              budget: Access.UNLIMITED_BUDGET,
              recipePolicy: { recipesOnly: false, allowedRecipeIds: null },
              portRanges: [],
              revision: 1,
              createdAt: AT,
            },
          ],
        }),
      );
      yield* node.answer(
        `GET /api/orgs/${ORG}/fleet`,
        json(Catalog.Fleet, {
          cursor: "boot:1",
          canCreateProject: true,
          projects: [
            {
              canCreate: true,
              canCustomize: true,
              canDelete: true,
              units: [],
              project: {
                id: PROJECT,
                organisationId: ORG,
                name: "mindustry",
                look: null,
                subnet: "10.0.0.0/24",
                revision: 1,
                createdAt: AT,
              },
            },
          ],
        }),
      );
      const play = yield* HtmlPlay.make(ScreenStage, {});
      yield* play.expect(HtmlLocator.role("heading", { name: "Backups", level: 1 })).toHaveCount(1);
      yield* pass(100);
      yield* play.expect(button("Back up now")).toHaveCount(1);
      yield* play.expect(HtmlLocator.role("list", { name: "Backup policies" })).toHaveCount(1);
    }),
  );

  it.effect("shows a backup that started even when its answer was lost", () =>
    Effect.gen(function* () {
      const node = yield* served;
      const start = `POST /api/volumes/${used.id}/backups`;
      yield* node.answer(start, Effect.succeed({ status: LOST_ANSWER, body: "" }));
      const play = yield* HtmlPlay.make(Stage, {});
      yield* pass(60);
      const rows = button(/^Backup actions for /u);
      yield* play.expect(rows).toHaveCount(1);
      yield* play.click(button("Back up now"));
      yield* pass(40);
      yield* play
        .expect(
          Locator.text(/The change may have been made\./u).pipe(
            Locator.inside(Locator.className("toast-root")),
          ),
        )
        .toHaveCount(1);
      yield* play.expect(button("Back up now")).toBeEnabled();

      const started = backupWith({ id: Ids.BackupId.make("bak_4rjwbb") });
      yield* node.answer(
        BACKUPS,
        json(Backups.BackupList, { cursor: "boot:1", backups: [started, backupWith()] }),
      );
      yield* node.report(backupStarted);
      yield* pass(60, "50 millis");
      yield* play.expect(rows).toHaveCount(2);
      const asked = yield* node.asked;
      assert.lengthOf(
        asked.filter((each) => each === start),
        1,
      );
    }),
  );
});
