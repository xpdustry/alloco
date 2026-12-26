import { type Builds, Ids } from "@alloco/contract";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";

import { BuildArgsEditor, BuildArgsEvents, BuildArgsMessage } from "./BuildArgsEditor.ts";
import { BuildSourceEvents, BuildSourceForm, BuildSourceMessage } from "./BuildSourceForm.ts";
import { savedBuildSource } from "./buildSourceView.ts";

const secret = { id: 1, name: "TOKEN", value: Redacted.make("s3cret"), secret: true, kept: false };
const plain = { id: 2, name: "MODE", value: Redacted.make("fast"), secret: false, kept: false };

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
  const main = { repository, ref: "main", context: ".", dockerfile: "Dockerfile" };
  const edited = (build: Builds.BuildCreate | null) =>
    BuildSourceEvents.Edited({
      edited: true,
      build: build === null ? null : Redacted.make(build),
    });
  const typed = BuildSourceMessage.UpdatedText({ field: "repository", value: repository });

  it.effect("submits named arguments and leaves blank rows out", () =>
    Effect.gen(function* () {
      const story = yield* form;
      const blank = { id: 3, name: "", value: Redacted.make(""), secret: false, kept: false };
      const build = {
        ...main,
        args: { TOKEN: { value: "s3cret", secret: true }, MODE: { value: "fast" } },
      };
      story
        .send(typed)
        .emitted(edited(main))
        .send(BuildSourceMessage.ChangedArgs({ args: [secret, plain, blank] }))
        .emitted(edited(build))
        .send(BuildSourceMessage.SubmittedForm())
        .emitted(BuildSourceEvents.Submitted({ build: Redacted.make(build) }));
    }),
  );

  it.effect("does not submit while an argument stops the build", () =>
    Effect.gen(function* () {
      const story = yield* form;
      const empty = { ...secret, value: Redacted.make("") };
      story
        .send(typed)
        .emitted(edited(main))
        .send(BuildSourceMessage.ChangedArgs({ args: [empty] }))
        .emitted(edited(null))
        .send(BuildSourceMessage.SubmittedForm());
    }),
  );

  it.effect("starts from a saved source and sends only the arguments that changed", () =>
    Effect.gen(function* () {
      const saved = savedBuildSource(
        {
          kind: "git",
          repository,
          ref: "main",
          context: ".",
          dockerfile: "Dockerfile",
          integrationId: null,
        },
        {
          TOKEN: { value: null, secret: true },
          MODE: { value: "fast", secret: false },
          OLD: { value: "1", secret: false },
        },
      );
      const story = (yield* Story.make(BuildSourceForm, {
        orgId: Ids.OrgId.make("org_3rjwbb"),
        formId: "form",
        recent: [],
        pending: false,
        problem: null,
        saved,
      })).keepPending("integrations");
      const [token, mode, old] = saved.draft.args;
      if (token === undefined || mode === undefined || old === undefined)
        return yield* Effect.die("the saved source has three arguments");
      const args = { OLD: null, MODE: { value: "slow" } };
      story
        .send(BuildSourceMessage.UpdatedText({ field: "context", value: "apps/web" }))
        .emitted(edited({ ...main, context: "apps/web" }))
        .send(
          BuildSourceMessage.ChangedArgs({
            args: [token, { ...mode, value: Redacted.make("slow") }],
          }),
        )
        .emitted(edited({ ...main, context: "apps/web", args }))
        .send(BuildSourceMessage.UpdatedText({ field: "context", value: "" }))
        .emitted(edited({ ...main, args }))
        .send(BuildSourceMessage.ChangedArgs({ args: [token, mode, old] }))
        .emitted(BuildSourceEvents.Edited({ edited: false, build: Redacted.make(main) }));
    }),
  );
});
