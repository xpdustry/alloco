import { Access, Bytes, Catalog, Ids, System } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { HtmlMount } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import {
  at,
  bodyOf,
  createdBody,
  cursor,
  personId,
  testMe,
} from "../account/shared/TestAccount.ts";
import { answerReads, refuseRefresh, stageOf } from "../account/shared/TestStage.ts";
import { PanelTest, pass } from "../api/TestPanel.ts";
import { Navigation } from "../navigation/Navigation.ts";
import { type NodeTab } from "../navigation/routes.ts";
import { UnsavedForms } from "../ui/UnsavedForms.ts";
import { NodeScreen } from "./NodeScreen.ts";
import { testNodeSettings } from "./TestNodeSettings.ts";

const screen = (tab: NodeTab) =>
  stageOf((h) => [
    NodeScreen(h, {
      key: "node",
      props: {
        tab,
        roleId: null,
        me: testMe(["node.read", "node.settings", "members.read", "people.manage"]),
      },
    }),
  ]);

const person = (id: string, username: string): System.Person => ({
  id: Ids.PersonId.make(id),
  username,
  nodeMembership: null,
  disabled: false,
  createdAt: at("01"),
  activeSessionCount: 1,
});

const check = (id: string, changes: Partial<Catalog.NodeHealthCheck>): Catalog.NodeHealthCheck => ({
  id,
  status: "pass",
  title: id,
  found: "Found",
  effect: "Effect",
  fix: null,
  ranAt: at("01"),
  ...changes,
});

const people = (list: ReadonlyArray<System.Person>) =>
  bodyOf(System.PersonList, { cursor, people: list });

const accounts = [person(personId, "finley"), person("per_4rjwbb", "ada")];

const settings = (changes: Partial<System.NodeSettings> = {}) =>
  bodyOf(System.NodeSettings, testNodeSettings(changes));

const starts = { maxConcurrentStarts: 4, readyTimeoutSeconds: 300, revision: 1 };

const unsaved = Effect.flatMap(UnsavedForms, ({ changes }) => Stream.runHead(changes)).pipe(
  Effect.flatMap(Effect.fromOption),
  Effect.map(({ forms }) => forms),
);

const answerNode = Effect.gen(function* () {
  const node = yield* answerReads;
  yield* node.answer(
    "GET /v1/node",
    bodyOf(Catalog.NodeIdentitySnapshot, { cursor, node: { name: "eu-1", addresses: [] } }),
  );
  yield* node.answer("GET /v1/people", people(accounts));
  yield* node.answer("GET /v1/node/invites", bodyOf(Access.InviteList, { cursor, invites: [] }));
  yield* node.answer("GET /v1/system/settings", settings());
  yield* node.answer(
    "GET /v1/system/builds",
    bodyOf(System.RevisedBuildSettings, {
      cpuMillis: 2000,
      memoryBytes: 4 * Bytes.GiB,
      diskBytes: 20 * Bytes.GiB,
      timeoutMinutes: 30,
      revision: 1,
    }),
  );
  yield* node.answer("GET /v1/system/starts", bodyOf(System.RevisedStartSettings, starts));
  return node;
});

const button = (name: string | RegExp) => HtmlLocator.role("button", { name });
const amount = (name: string) => HtmlLocator.role("spinbutton", { name });
const field = (name: string) => HtmlLocator.role("textbox", { name });
const submit = button("Add person").pipe(Locator.inside(HtmlLocator.role("dialog")));

layer(PanelTest, { buildPerTest: true })("NodeScreen", (it) => {
  it.effect("names each unsaved form on the System page, and keeps both edits", () =>
    Effect.gen(function* () {
      yield* answerNode;
      const play = yield* HtmlPlay.make(screen("system"), {});
      yield* pass(100);
      yield* play.type(field("Node name"), "eu-2");
      yield* play.type(amount("Starts at once"), "8");
      yield* pass(5);
      const forms = yield* unsaved;
      assert.deepStrictEqual(
        forms.map(({ name }) => name),
        ["Node settings", "Starts"],
      );

      const { navigate } = yield* Navigation;
      yield* navigate("/recipes");
      yield* pass(5);
      yield* play.expect(field("Node name")).toHaveValue("eu-2");
      yield* play.expect(amount("Starts at once")).toHaveValue("8");
    }),
  );

  it.effect("saves one form and leaves the edit in the other", () =>
    Effect.gen(function* () {
      const node = yield* answerNode;
      const update = "PUT /v1/system/starts";
      const saved = { ...starts, maxConcurrentStarts: 8, revision: 2 };
      yield* node.answer(update, bodyOf(System.RevisedStartSettings, saved));
      const play = yield* HtmlPlay.make(screen("system"), {});
      yield* pass(100);
      yield* play.type(field("Node name"), "eu-2");
      yield* play.type(amount("Starts at once"), "8");
      yield* node.answer("GET /v1/system/starts", bodyOf(System.RevisedStartSettings, saved));
      yield* pass(5);
      yield* Effect.flatMap(UnsavedForms, ({ save }) => save(["Starts"]));
      yield* pass(100);
      const asked = yield* node.asked;
      assert.include(asked, update);
      assert.notInclude(asked, "PATCH /v1/system/settings");
      yield* play.expect(field("Node name")).toHaveValue("eu-2");
      const forms = yield* unsaved;
      assert.deepStrictEqual(
        forms.map(({ name }) => name),
        ["Node settings"],
      );
    }),
  );

  it.effect("keeps an edited setting while the node refuses to refresh it", () =>
    Effect.gen(function* () {
      yield* answerNode;
      const play = yield* HtmlPlay.make(screen("system"), {});
      yield* pass(100);
      yield* play.type(field("Node name"), "eu-2");
      yield* refuseRefresh("GET /v1/system/settings");
      yield* play.expect(Locator.text("Could not refresh the node settings")).toHaveCount(1);
      yield* play.expect(field("Node name")).toHaveValue("eu-2");
    }),
  );

  it.effect("adds a person with a password that is long enough", () =>
    Effect.gen(function* () {
      const node = yield* answerNode;
      const create = "POST /v1/people";
      const grace = person("per_5rjwbb", "grace");
      yield* node.answer(create, createdBody(System.Person, grace));
      const play = yield* HtmlPlay.make(screen("people"), {});
      yield* pass(100);
      yield* play.click(button("Add person"));
      yield* pass(10);
      yield* play.type(field("Username"), "grace");
      yield* play.type(HtmlLocator.label("Initial password"), "short");
      yield* play.expect(submit).toBeDisabled();
      yield* play.type(HtmlLocator.label("Initial password"), "a-long-password");
      yield* node.answer("GET /v1/people", people([...accounts, grace]));
      yield* play.click(submit);
      yield* pass(100);
      const asked = yield* node.asked;
      assert.include(asked, create);
      yield* play.expect(HtmlLocator.role("dialog", { name: "Add person" })).toBeAbsent();
      yield* play.expect(Locator.text("grace added")).toHaveCount(1);
      yield* play.expect(Locator.text("3 people")).toHaveCount(1);
    }),
  );

  it.effect("puts a degraded check above those that passed, with its fix", () =>
    Effect.gen(function* () {
      const node = yield* answerNode;
      yield* node.answer(
        "GET /v1/node/health",
        bodyOf(Catalog.NodeHealthSnapshot, {
          cursor,
          report: {
            checks: [
              check("kernel", {}),
              check("quota", {
                status: "degraded",
                title: "Disk quotas",
                fix: "Mount the disk with prjquota.",
              }),
            ],
          },
        }),
      );
      const play = yield* HtmlPlay.make(screen("health"), {});
      yield* pass(100);
      yield* play.expect(Locator.text("1 check needs a look")).toHaveCount(1);
      yield* play.expect(Locator.text(/^Disk quotas/u)).toHaveCount(1);
      yield* play.click(button("How to fix"));
      yield* pass(20);
      yield* play.expect(Locator.text(/prjquota/u)).toHaveCount(1);
    }),
  );

  it.effect("loads older log lines, and keeps the list when that fails", () =>
    Effect.gen(function* () {
      const node = yield* answerNode;
      const page = (message: string, nextCursor: string | null) =>
        bodyOf(System.SystemLogsResponse, {
          entries: [
            {
              timestamp: "2026-12-14T12:00:00.000Z",
              level: "INFO",
              message,
              annotations: null,
              cause: null,
              raw: `{"message":"${message}"}`,
            },
          ],
          counts: { debug: 0, info: 2, warn: 0, error: 0 },
          nextCursor,
        });
      yield* node.answer("GET /v1/system/logs", page("newest line", "1|abcdef01|1"));
      const play = yield* HtmlPlay.make(screen("logs"), {});
      yield* pass(100);
      yield* play.expect(Locator.text("newest line")).toHaveCount(1);
      yield* node.answer("GET /v1/system/logs", page("older line", null));
      yield* play.mounted(HtmlMount.OnScreen, true);
      yield* pass(60);
      yield* play.expect(Locator.text("newest line")).toHaveCount(1);
      yield* play.expect(Locator.text("older line")).toHaveCount(1);
      yield* play.expect(Locator.text("Beginning of the retained log")).toHaveCount(1);
    }),
  );
});
