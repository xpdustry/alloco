import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Redacted from "effect/Redacted";
import { ToastProvider } from "effect/ui/kit";
import { Story } from "effect/ui/testing";

import { notice } from "../ui/notices.ts";
import { UnitDialogEvents } from "./makeUnitDialog.ts";
import { configuredUnit, staleRevision, testVariable } from "./TestUnitSections.ts";
import { recipeIn, recipeVariables } from "./unitRecipeFacts.ts";
import { fieldsOf, VariableDialog, VariableDialogMessage } from "./unitVariableDialogs.ts";
import {
  renamed,
  type VariableDraft,
  variableDraftOf,
  type VariableSubject,
} from "./unitVariableDraft.ts";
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
  it.effect("keeps a typed secret a secret when someone removes the variable", () =>
    Effect.gen(function* () {
      const secret = testVariable({ kind: "secret", value: null });
      const props = { open: true, subject: { ...subject, own: [secret] }, mayRestart: false };
      for (const own of [[], [testVariable({ value: "plain", revision: 9 })]]) {
        const story = yield* Story.make(VariableDialog, props);
        const field = fieldsOf(variableDraftOf(props.subject), props.subject).find(
          ({ key }) => key === "value",
        );
        if (field?.kind !== "secret") return assert.fail("not a secret field");
        story
          .send(VariableDialogMessage.Edited({ draft: field.set(Redacted.make("mine")) }))
          .props({ ...props, subject: { ...subject, own } })
          .send(save);
        assert.deepInclude(story.pending[0]?.command.args, {
          change: {
            op: "set",
            key: "MOTD",
            kind: "secret",
            value: Redacted.make("mine"),
            revision: own[0]?.revision ?? null,
          },
        });
        story
          .resolve(EditVariable, undefined)
          .sent(ToastProvider, notice("success", "MOTD saved"))
          .emitted(UnitDialogEvents.Closed({ saved: true }));
      }
    }),
  );

  it.effect("replaces the value that someone else saved meanwhile", () =>
    Effect.gen(function* () {
      const props = { open: true, subject, mayRestart: false };
      const story = yield* Story.make(VariableDialog, props);
      story.send(typed("mine")).send(save);
      story.fail(EditVariable, { ...staleRevision, requestId: null });
      story.props({
        ...props,
        subject: { ...subject, own: [testVariable({ value: "theirs", revision: 3 })] },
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

describe("fieldsOf", () => {
  const saved = testVariable({ kind: "secret", value: null });
  const subjects = [
    { ...subject, own: [saved] },
    { ...subject, action: "override", own: [], inherited: [saved] },
  ] as const;

  it("goes back to where it started once an edit is taken back", () => {
    for (const each of subjects) {
      const start = variableDraftOf(each);
      const fields = fieldsOf(start, each);
      for (const field of fields) {
        if (field.kind === "secret") {
          const typedIn = field.set(Redacted.make("mine"));
          const again = fieldsOf(typedIn, each).find(({ kind }) => kind === "secret");
          if (again?.kind !== "secret") return assert.fail("not a secret field any more");
          assert.isTrue(Equal.equals(again.set(Redacted.make("")), start));
        }
        if (field.kind === "check" && field.key === "generate") {
          const again = fieldsOf(field.set(true), each).find(({ key }) => key === "generate");
          if (again?.kind !== "check") return assert.fail("no box to untick");
          assert.isTrue(Equal.equals(again.set(false), start));
        }
      }
      assert.includeMembers(
        fields.map(({ key }) => key),
        ["value", "generate"],
      );
    }
  });

  it("goes back to a plain value once Secret is unticked", () => {
    const start = variableDraftOf(subject);
    const box = (draft: VariableDraft) => {
      const field = fieldsOf(draft, subject).find(({ key }) => key === "secret");
      return field?.kind === "check" ? field : assert.fail("no box to tick");
    };
    assert.isTrue(Equal.equals(box(box(start).set(true)).set(false), start));
  });
});
