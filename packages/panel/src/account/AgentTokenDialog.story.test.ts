import { Access, BuiltInRoles, Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpApiClientError } from "effect/http-api";
import * as Schema from "effect/Schema";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";

import { ReadClock } from "../ui/RelativeTime.ts";
import { MintToken } from "./accountCommands.ts";
import { AgentTokenDialogMessage as Message, AgentTokenDialogNoDeps } from "./AgentTokenDialog.ts";
import { TokenRequest } from "./agentTokenForm.ts";
import { cursor } from "./shared/TestAccount.ts";
import { acme, answered, directory, night, web } from "./shared/TestDirectory.ts";

const now = DateTime.makeUnsafe("2026-12-26T12:00:00Z");
const { OPERATOR_ROLE_ID, OWNER_ROLE_ID } = BuiltInRoles;
const OPERATOR = Ids.RoleId.make(OPERATOR_ROLE_ID);
const isChecks = Schema.is(Schema.Struct({ checks: Schema.Array(Access.Check) }));
const QUERIES = ["gives", "offers", "whole"] as const;

const opened = Effect.map(
  Story.make(AgentTokenDialogNoDeps, { request: null, directory }),
  (story) => {
    const answer = () => {
      for (const name of QUERIES) {
        const { args } = story.queryInfo.find((each) => each.name === name) ?? {};
        if (!isChecks(args)) continue;
        story.loaded(name, {
          cursor,
          answers: args.checks.map((check) => ({
            check,
            decision: {
              status: answered(check).allowed ? ("allow" as const) : ("deny" as const),
              reason: null,
              missing: [],
              extendUrl: null,
            },
          })),
        });
      }
    };
    story.props({ request: TokenRequest.Mint(), directory }).resolve(ReadClock, now);
    answer();
    answer();
    if (story.pending.some(({ command }) => command.name === HtmlCommand.Focus.name))
      story.resolve(HtmlCommand.Focus, { found: true });
    return { story, answer };
  },
);

describe("AgentTokenDialog", () => {
  it.effect("saves a role everywhere on the scopes it showed when it was saved", () =>
    Effect.gen(function* () {
      const { story, answer } = yield* opened;
      story
        .send(Message.UpdatedName({ name: "laptop" }))
        .send(Message.PickedEverywhereRole({ role: OPERATOR_ROLE_ID }));
      story.keepPending("whole").send(Message.ClickedSave()).expectNone();
      answer();
      story.send(Message.ClickedSave());
      story
        .keepPending(ReadClock)
        .props({ request: TokenRequest.Mint(), directory: { ...directory, places: [] } });
      story.resolve(ReadClock, now);
      const [minting] = story.pending;
      assert.deepNestedPropertyVal(minting?.command.args, "payload.grants", [
        { scope: acme, roleId: OPERATOR },
        { scope: web, roleId: OPERATOR },
      ]);
      story
        .fail(MintToken, HttpApiClientError.HttpApiClientError.make({ kind: "TransportError" }))
        .keepPending("whole");
    }),
  );

  it.effect("opens custom permissions on separate scopes, with the role kept on each", () =>
    Effect.gen(function* () {
      const { story, answer } = yield* opened;
      story.send(Message.PickedEverywhereRole({ role: OPERATOR_ROLE_ID }));
      answer();
      story.send(Message.ClickedSplit({ custom: true }));
      answer();
      const { form } = story.model;
      assert.strictEqual(story.model.arrived, acme);
      assert.deepStrictEqual(form?.custom, { scope: acme, open: true });
      assert.deepStrictEqual(
        form?.access._tag === "Scopes" &&
          form.access.drafts.map(({ scope, role }) => [scope, role]),
        [
          [acme, OPERATOR],
          [web, OPERATOR],
        ],
      );
    }),
  );

  it.effect("leaves behind a role that may not be given on the scope a row moves to", () =>
    Effect.gen(function* () {
      const { story, answer } = yield* opened;
      story.send(Message.PickedEverywhereRole({ role: OWNER_ROLE_ID }));
      answer();
      story.send(Message.ClickedSplit({ custom: false }));
      answer();
      story.send(Message.PickedScope({ from: web, scope: night }));
      const { form, arrived } = story.model;
      assert.deepStrictEqual(
        form?.access._tag === "Scopes" &&
          form.access.drafts.map(({ scope, role }) => [scope, role]),
        [
          [acme, Ids.RoleId.make(OWNER_ROLE_ID)],
          [night, null],
        ],
      );
      assert.strictEqual(arrived, night);
    }),
  );

  it.effect("asks nothing more once it is closed", () =>
    Effect.gen(function* () {
      const { story } = yield* opened;
      story.props({ request: null, directory });
      assert.deepStrictEqual(
        story.queryInfo.filter(({ args }) => args !== undefined),
        [],
      );
    }),
  );
});
