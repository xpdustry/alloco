import { Ids } from "@alloco/contract";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";

import { BuildArgsEditor, BuildArgsEvents, BuildArgsMessage } from "./BuildArgsEditor.ts";
import { BuildSourceEvents, BuildSourceForm, BuildSourceMessage } from "./BuildSourceForm.ts";

const secret = { id: 1, name: "TOKEN", value: Redacted.make("s3cret"), secret: true };
const plain = { id: 2, name: "MODE", value: Redacted.make("fast"), secret: false };

describe("BuildArgsEditor", () => {
  it.effect("changes only the argument it was asked to", () =>
    Effect.gen(function* () {
      const story = yield* Story.make(BuildArgsEditor, { args: [secret, plain], disabled: false });
      story
        .send(BuildArgsMessage.ToggledSecret({ id: 2, secret: true }))
        .emitted(BuildArgsEvents.Changed({ args: [secret, { ...plain, secret: true }] }))
        .send(BuildArgsMessage.ClickedRemove({ id: 1 }))
        .emitted(BuildArgsEvents.Changed({ args: [plain] }))
        .resolve(HtmlCommand.Focus, { found: true });
    }),
  );
});

describe("BuildSourceForm", () => {
  const form = Effect.map(
    Story.make(BuildSourceForm, {
      orgId: Ids.OrgId.make("org_3rjwbb"),
      formId: "form",
      recent: [],
      pending: false,
      problem: null,
    }),
    (story) => story.keepPending("integrations"),
  );
  const repository = "https://github.com/xpdustry/alloco";
  const typed = BuildSourceMessage.UpdatedText({ field: "repository", value: repository });

  it.effect("submits named arguments and leaves blank rows out", () =>
    Effect.gen(function* () {
      const story = yield* form;
      const blank = { id: 3, name: "", value: Redacted.make(""), secret: false };
      story
        .send(typed)
        .emitted(BuildSourceEvents.Edited({ edited: true, ready: true }))
        .send(BuildSourceMessage.ChangedArgs({ args: [secret, plain, blank] }))
        .emitted(BuildSourceEvents.Edited({ edited: true, ready: true }))
        .send(BuildSourceMessage.SubmittedForm())
        .emitted(
          BuildSourceEvents.Submitted({
            build: Redacted.make({
              repository,
              ref: "main",
              args: { TOKEN: { value: "s3cret", secret: true }, MODE: { value: "fast" } },
            }),
          }),
        );
    }),
  );

  it.effect("does not submit while an argument stops the build", () =>
    Effect.gen(function* () {
      const story = yield* form;
      const empty = { ...secret, value: Redacted.make("") };
      story
        .send(typed)
        .emitted(BuildSourceEvents.Edited({ edited: true, ready: true }))
        .send(BuildSourceMessage.ChangedArgs({ args: [empty] }))
        .emitted(BuildSourceEvents.Edited({ edited: true, ready: false }))
        .send(BuildSourceMessage.SubmittedForm());
    }),
  );
});
