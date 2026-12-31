import { Builds, Ids } from "@alloco/contract";
import { assert, layer, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Component } from "effect/ui";
import { HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { stageOf } from "../access/TestStage.ts";
import { refusal, TestNode } from "../api/TestNode.ts";
import { outlastRetries, PanelTest, pass } from "../api/TestPanel.ts";
import { ServerOrigin } from "../navigation/routes.ts";
import {
  button,
  configuredUnit,
  replyWith,
  serveNetwork,
  serveVolumes,
  testProject,
  textbox,
  timesAsked,
  words,
} from "../server/settings/TestUnitSections.ts";
import { EMPTY_SERVER, keptOf, KeptServer, withBuild } from "./createServerDraft.ts";
import { CreateServerScreen } from "./CreateServerScreen.ts";
import { projectsRecipesLayer } from "./projectsRecipesApi.ts";

const build: Builds.Build = {
  id: Ids.BuildId.make("bld_3rjwbb"),
  projectId: testProject.id,
  repository: Builds.Repository.make("https://github.com/acme/demo"),
  ref: "main",
  context: ".",
  dockerfile: "Dockerfile",
  dockerfileContent: null,
  integrationId: null,
  args: {},
  commit: "a1b2c3d".padEnd(40, "0"),
  imageId: null,
  imageBytes: null,
  imageAvailable: true,
  state: "succeeded",
  error: null,
  operationId: Ids.OperationId.make("op_3rjwbb"),
  actor: "system",
  createdAt: DateTime.makeUnsafe("2026-12-01T12:00:00Z"),
  finishedAt: DateTime.makeUnsafe("2026-12-01T12:01:00Z"),
};

const OWN = `GET /api/builds/${build.id}`;
const PROJECT = `/api/projects/${testProject.id}`;
const kept = `alloco_draft_next-server_${testProject.id}`;

const encodeDraft = Schema.encodeEffect(Schema.fromJsonString(KeptServer));

const answerBuild = (read: Builds.Build) =>
  replyWith(Builds.BuildSnapshot, { cursor: "boot:1", build: read });

const Screen = CreateServerScreen.pipe(Component.provide(projectsRecipesLayer));
const Stage = stageOf((h) => [
  Screen(h, {
    key: "wizard",
    props: { projectId: testProject.id, origin: ServerOrigin.Blank() },
  }),
]);

/** The wizard after a reload: this tab kept a draft of a build that no list holds any more. */
const reloaded = Effect.fn("reloaded")(function* (
  own: ReturnType<typeof answerBuild> | ReturnType<typeof refused>,
) {
  const draft = yield* encodeDraft(keptOf(withBuild(EMPTY_SERVER, build)));
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => (key === kept ? draft : null),
    setItem: () => {},
    removeItem: () => {},
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
  const unit = configuredUnit();
  const node = yield* TestNode;
  yield* serveNetwork(unit, { ports: [], domains: [] });
  yield* serveVolumes(unit, []);
  yield* node.answer(
    `GET ${PROJECT}/builds`,
    replyWith(Builds.BuildList, { cursor: "boot:1", builds: [], nextBefore: null }),
  );
  yield* node.answer(OWN, own);
  const play = yield* HtmlPlay.make(Stage, {});
  yield* pass(100);
  return { node, play };
});

const refused = (status: number) => Effect.succeed(refusal(status, "Not now"));

const name = textbox("Name");
const unavailable = Locator.text(/This build is unavailable/u);
const unchecked = words("Could not check the selected build");

layer(PanelTest, { buildPerTest: true })("CreateServerScreen", (it) => {
  it.effect.each([
    { gone: "lost its image", read: { ...build, imageAvailable: false } },
    {
      gone: "belongs to another project",
      read: { ...build, projectId: Ids.ProjectId.make("prj_4rjwbb") },
    },
  ])("waits for the build of a kept draft, then says that it $gone", ({ read }) =>
    Effect.gen(function* () {
      const answered = yield* Deferred.make<void>();
      const { play } = yield* reloaded(
        Deferred.await(answered).pipe(Effect.andThen(answerBuild(read))),
      );
      // Both lists answered without it, so only its own read can say.
      const lists = yield* timesAsked(`GET ${PROJECT}/builds`);
      assert.isAtLeast(lists, 2);
      yield* play.expect(words("Loading source…")).toHaveCount(1);
      yield* play.expect(name).toBeAbsent();
      yield* play.expect(unavailable).toBeAbsent();

      yield* Deferred.succeed(answered, undefined);
      yield* pass(40);
      yield* play.expect(unavailable).toHaveCount(1);
      yield* play.expect(name).toBeAbsent();
    }),
  );

  it.effect.each([503, 429])("asks again for a kept build after a %i", (status) =>
    Effect.gen(function* () {
      const { node, play } = yield* reloaded(refused(status));
      yield* outlastRetries;
      yield* play.expect(unchecked).toHaveCount(1);
      yield* play.expect(unavailable).toBeAbsent();
      yield* node.answer(OWN, answerBuild(build));
      yield* play.click(button("Try again"));
      yield* pass(100);
      yield* play.expect(unchecked).toBeAbsent();
      yield* play.expect(name).toHaveValue("demo");
    }),
  );

  it.effect("drops a build it already read once the node refuses it", () =>
    Effect.gen(function* () {
      const { node, play } = yield* reloaded(answerBuild(build));
      yield* play.expect(name).toHaveValue("demo");
      yield* node.answer(OWN, refused(404));
      yield* node.changedOnNode("build");
      yield* pass(60, "50 millis");
      yield* play.expect(unavailable).toHaveCount(1);
      yield* play.expect(name).toBeAbsent();
    }),
  );
});
