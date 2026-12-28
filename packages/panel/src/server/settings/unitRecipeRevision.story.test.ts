import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { ToastProvider } from "effect/ui/kit";
import { Story } from "effect/ui/testing";

import { notice } from "../../ui/notices.ts";
import { diffLines } from "../../ui/textLineDiff.ts";
import {
  UnitRecipeRevisionDialog,
  UnitRecipeRevisionEvents,
  UnitRecipeRevisionMessage,
} from "./RecipeRevisionDialog.ts";
import { askedProblem, movePlanOf } from "./recipeRevisionPlan.ts";
import {
  newestRevision,
  pinnedRevision,
  recipeUnit,
  staleRevision,
  testVariable,
} from "./TestUnitSections.ts";
import { recipeIn } from "./unitRecipeFacts.ts";
import { SaveUnit } from "./unitSectionsApi.ts";

const unit = recipeUnit();
const values = { REGION: Redacted.make("eu") };

describe("UnitRecipeRevisionDialog", () => {
  it.effect("sends the revision with its values, and keeps them after a refusal", () =>
    Effect.gen(function* () {
      const story = yield* Story.make(UnitRecipeRevisionDialog, {
        open: true,
        unit,
        mayRestart: false,
      });
      const cursor = "boot:1";
      const { yaml: _, ...summary } = newestRevision;
      story
        .loaded("current", { cursor, revision: pinnedRevision })
        .loaded("revisions", [{ cursor, revisions: [summary], nextBefore: null }])
        .loaded("target", { cursor, revision: newestRevision })
        .loaded("own", { cursor, variables: [] })
        .loaded("project", { cursor, variables: [] })
        .loaded("ports", { cursor, ports: [] })
        .loaded("files", { cursor, files: [] });
      const save = UnitRecipeRevisionMessage.ClickedSave({
        step: "save",
        revisionId: newestRevision.id,
        values,
      });
      const draft = { picked: newestRevision.id, values };
      story.send(UnitRecipeRevisionMessage.Edited({ draft })).send(save);
      assert.deepInclude(story.pending[0]?.command.args, {
        revision: 3,
        patch: { recipeRevisionId: newestRevision.id, values },
      });
      story.fail(SaveUnit, { ...staleRevision, requestId: null });
      assert.deepStrictEqual(story.model.draft, draft);
      story
        .send(save)
        .resolve(SaveUnit, undefined)
        .sent(ToastProvider, notice("success", "survival saved"))
        .emitted(UnitRecipeRevisionEvents.Closed());
    }),
  );
});

describe("movePlanOf", () => {
  it("blocks on a missing volume and refuses a value outside the choices", () => {
    const from = recipeIn(pinnedRevision.yaml);
    const to = recipeIn(`${newestRevision.yaml}volumes: [{ name: data, target: /data }]\n`);
    assert.isNotNull(from);
    assert.isNotNull(to);
    if (from === null || to === null) return;
    const plan = movePlanOf(from, to, {
      unit,
      own: [testVariable({ key: "SLOTS", value: "90" })],
      project: [],
      ports: [],
      files: [],
    });
    assert.deepStrictEqual(plan.blockers, [
      "This revision needs a volume at /data (data). Mount one under Volumes first.",
    ]);
    assert.deepStrictEqual(
      plan.asks.map(({ variable, problem }) => [variable.key, problem]),
      [
        ["SLOTS", "SLOTS must be between 1 and 64."],
        ["REGION", null],
      ],
    );
    const region = plan.asks[1];
    assert.isDefined(region);
    if (region !== undefined)
      assert.strictEqual(askedProblem(region, "mars"), "REGION must be one of: eu, us.");
  });
});

describe("diffLines", () => {
  it("numbers the lines of both revisions", () => {
    assert.deepStrictEqual(diffLines("a\nb\nc\n", "a\nx\nc\n"), [
      { kind: "same", text: "a", before: 1, after: 1 },
      { kind: "removed", text: "b", before: 2 },
      { kind: "added", text: "x", after: 2 },
      { kind: "same", text: "c", before: 3, after: 3 },
    ]);
  });
});
