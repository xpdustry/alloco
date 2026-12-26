import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { ToastProvider } from "effect/ui/kit";
import { Story } from "effect/ui/testing";

import { notice } from "../ui/notices.ts";
import { UnitDialogEvents } from "./makeUnitDialog.ts";
import { configuredUnit, staleRevision, testVariable } from "./TestUnitSections.ts";
import { recipeIn, recipeVariables } from "./unitRecipeFacts.ts";
import { fieldsOf, VariableDialog, VariableDialogMessage } from "./unitVariableDialogs.ts";
import { renamed, type VariableDraft, type VariableSubject } from "./unitVariableDraft.ts";
import { EditVariable, type VariableOwner } from "./unitVariablesApi.ts";

const subject = {
  owner: { kind: "unit", id: configuredUnit().id },
  action: "edit",
  key: "MOTD",
  own: [testVariable()],
  inherited: [],
  definitions: [],
  fixed: [],
  writes: { value: true, secret: true },
} satisfies VariableSubject & { readonly owner: VariableOwner };

const save = VariableDialogMessage.ClickedSave({ step: "save" });
const typed = (value: string) =>
  VariableDialogMessage.Edited({
    draft: { key: "MOTD", secret: false, value: Redacted.make(value) },
  });

describe("VariableDialog", () => {
  it.effect("says that the value changed before it replaces it", () =>
    Effect.gen(function* () {
      const props = { open: true, subject, mayRestart: false };
      const story = yield* Story.make(VariableDialog, props);
      story.send(typed("mine")).send(save);
      story.fail(EditVariable, { ...staleRevision, requestId: null });
      story.props({
        ...props,
        subject: { ...subject, own: [testVariable({ value: "theirs", revision: 3 })] },
      });
      assert.deepInclude(story.model.rebased, {
        detail: "Current value: theirs. Save to replace it with your value.",
      });
      story.send(save);
      assert.deepStrictEqual(story.pending[0]?.command.args, {
        owner: subject.owner,
        change: {
          op: "set",
          key: "MOTD",
          kind: "value",
          value: Redacted.make("mine"),
          revision: 3,
        },
      });
      story
        .resolve(EditVariable, undefined)
        .sent(ToastProvider, notice("success", "MOTD saved"))
        .emitted(UnitDialogEvents.Closed({ saved: true }));
    }),
  );

  it.effect("has the node make up a secret, sending no value", () =>
    Effect.gen(function* () {
      const secret = { ...subject, own: [testVariable({ kind: "secret", value: null })] };
      const story = yield* Story.make(VariableDialog, {
        open: true,
        subject: secret,
        mayRestart: false,
      });
      story
        .send(
          VariableDialogMessage.Edited({
            draft: { key: "MOTD", secret: true, value: Redacted.make(""), generate: true },
          }),
        )
        .send(save);
      assert.deepStrictEqual(story.pending[0]?.command.args, {
        owner: subject.owner,
        change: { op: "generate", key: "MOTD", revision: secret.own[0]?.revision },
      });
      story
        .resolve(EditVariable, undefined)
        .sent(ToastProvider, notice("success", "MOTD saved"))
        .emitted(UnitDialogEvents.Closed({ saved: true }));
    }),
  );

  it("asks for a value again once Secret was off, though Generate was on before", () => {
    const generated = { key: "MOTD", secret: true, value: Redacted.make(""), generate: true };
    const toggled = (draft: VariableDraft, secret: boolean) => {
      const field = fieldsOf(draft, subject).find(({ key }) => key === "secret");
      return field?.kind === "check" ? field.set(secret) : assert.fail("no Secret box");
    };
    const typedIn = { ...toggled(generated, false), value: Redacted.make("mine") };
    const back = toggled(typedIn, true);
    assert.isTrue(fieldsOf(back, subject).some(({ key }) => key === "value"));
    assert.strictEqual(Redacted.value(back.value), "mine");
  });

  it("says who may not save a generated secret", () => {
    const draft = { key: "MOTD", secret: true, value: Redacted.make(""), generate: true };
    const told = fieldsOf(draft, { ...subject, writes: { value: true, secret: false } });
    assert.deepNestedInclude(
      told.find(({ kind }) => kind === "aside"),
      { words: "You do not have permission to save secret variables on this server." },
    );
  });

  it("clears a typed secret when the new name takes a plain value", () => {
    const recipe = recipeIn(
      "{ slug: web, name: Web, runtime: { image: web, user: { uid: 1000, gid: 1000 } }, variables: { SLOTS: { type: integer } } }",
    );
    assert.isNotNull(recipe);
    const adding = {
      ...subject,
      action: "add",
      definitions: recipe === null ? [] : recipeVariables(recipe),
    } satisfies VariableSubject;
    const secret = { key: "TOKEN", secret: true, value: Redacted.make("s3cret") };
    assert.strictEqual(Redacted.value(renamed(secret, "SLOTS", adding).value), "");
    assert.strictEqual(renamed(secret, "OTHER", adding).secret, true);
  });
});
