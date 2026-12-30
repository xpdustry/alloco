import { Builds, Ids, Sources } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { ALLOWED } from "../../api/accessGates.ts";
import { refusal, TestNode } from "../../api/TestNode.ts";
import { outlastRetries, PanelTest, pass } from "../../api/TestPanel.ts";
import { CodeHost } from "../../files/FileTextEditor.ts";
import { UnsavedForms } from "../../ui/UnsavedForms.ts";
import { SourceCard } from "./SourceCard.ts";
import { SourceSection } from "./SourceSection.ts";
import {
  configuredUnit,
  replyJson,
  replyWith,
  serveSource,
  serveUnit,
  stageOf,
  testProject,
  testSource,
  textbox,
  unitPath,
  words,
} from "./TestUnitSections.ts";

const unit = configuredUnit();
const Settings = stageOf((h) => [
  SourceSection(h, { key: "source", props: { unit, orgId: testProject.organisationId } }),
]);

const operationId = Ids.OperationId.make("op_3rjwbb");
const deployOf = (rest: Partial<Sources.UnitDeploy>): Sources.UnitDeploy => ({
  operationId,
  state: "deploying",
  undo: false,
  upToDate: false,
  buildId: null,
  commit: null,
  error: null,
  startedAt: DateTime.makeUnsafe("2026-12-01T13:00:00Z"),
  finishedAt: null,
  ...rest,
});
const FAILED = deployOf({
  state: "failed",
  error: "The image could not be pulled.",
  finishedAt: DateTime.makeUnsafe("2026-12-01T13:01:00Z"),
});

const pill = Effect.flatMap(UnsavedForms, ({ changes }) => Stream.runHead(changes)).pipe(
  Effect.map(Option.match({ onNone: () => [], onSome: ({ forms }) => forms })),
);
const save = Effect.flatMap(UnsavedForms, (forms) => forms.save(null));

const DEPLOY = `POST ${unitPath("/actions/deploy")}`;
const accepted = replyWith(Sources.DeployResult, { unitId: unit.id, operationId, buildId: null });
const decodeRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const sent = Effect.flatMap(TestNode, ({ bodiesOf }) =>
  Effect.flatMap(bodiesOf(DEPLOY), (bodies) =>
    Effect.forEach(bodies, (body) => decodeRequest(body), { concurrency: 1 }),
  ),
);

const repository = Builds.Repository.make("https://github.com/acme/web");
const buildOf = (id: Ids.BuildId, args: Builds.Build["args"]): Builds.Build => ({
  id,
  projectId: unit.projectId,
  repository,
  ref: "main",
  context: ".",
  dockerfile: "Dockerfile",
  dockerfileContent: null,
  integrationId: null,
  args,
  commit: "b".repeat(40),
  imageId: null,
  imageBytes: null,
  imageAvailable: true,
  state: "succeeded",
  error: null,
  operationId,
  actor: "system",
  createdAt: DateTime.makeUnsafe("2026-12-01T12:00:00Z"),
  finishedAt: DateTime.makeUnsafe("2026-12-01T12:01:00Z"),
});

const serveGit = Effect.fn("serveGit")(function* (build: Builds.Build, status = 200, ref = "main") {
  const { answer } = yield* TestNode;
  const release = testSource().current;
  if (release === null) return yield* Effect.die("the source has an image");
  yield* serveSource(
    testSource({
      source: {
        kind: "git",
        repository,
        ref,
        context: ".",
        dockerfile: "Dockerfile",
        integrationId: null,
      },
      current: { ...release, buildId: build.id, ref, commit: build.commit },
    }),
  );
  yield* answer(
    `GET /api/builds/${build.id}`,
    status === 200
      ? replyWith(Schema.Struct({ cursor: Schema.String, build: Builds.Build }), {
          cursor: "boot:1",
          build,
        })
      : Effect.succeed(refusal(status, "The node is busy")),
  );
});
const first = Ids.BuildId.make("bld_3rjwbb");
const second = Ids.BuildId.make("bld_4rjwbb");

layer(PanelTest, { buildPerTest: true })("SourceSection", (it) => {
  it.effect("deploys an edited image, and keeps the edit until the deploy landed", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* serveUnit(unit);
      const play = yield* HtmlPlay.make(Settings, { unitId: unit.id });
      yield* pass(200);
      yield* play.type(textbox("Image"), "acme/web 2");
      const typing = yield* pill;
      assert.deepStrictEqual(typing, [{ name: "Source", verb: "Deploy", blocked: true }]);
      yield* play.type(textbox("Image"), "acme/web:2");
      yield* node.answer(DEPLOY, accepted);
      yield* save;
      yield* pass(400);
      const asked = yield* sent;
      assert.deepStrictEqual(asked, [{ source: { kind: "image", image: "acme/web:2" } }]);
      const carried = yield* pill;
      assert.isEmpty(carried);
      // The source was read before the node had recorded the deploy.
      yield* play.expect(textbox("Image")).toHaveValue("acme/web:2");

      yield* serveSource(testSource({ deploy: FAILED }));
      yield* node.rename("survival");
      yield* pass(400);
      yield* play.expect(textbox("Image")).toHaveValue("acme/web:2");
      const failed = yield* pill;
      assert.deepStrictEqual(failed, [{ name: "Source", verb: "Deploy", blocked: false }]);
    }),
  );

  it.effect("shows the source as plain values without the right to change it", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* serveUnit(unit);
      yield* node.answer(
        "POST /api/checks",
        replyJson({
          cursor: "boot:1",
          decisions: Array.from({ length: 24 }, () => ({
            status: "deny",
            reason: "No access.",
            missing: [],
            extendUrl: null,
          })),
        }),
      );
      const play = yield* HtmlPlay.make(Settings, { unitId: unit.id });
      yield* pass(200);
      yield* play.expect(words("ghcr.io/acme/web:1")).toHaveCount(1);
      yield* play.expect(textbox("Image")).toBeAbsent();
    }),
  );

  it.effect("leaves build arguments alone that it could not read", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* serveUnit(unit);
      yield* serveGit(buildOf(first, {}), 500);
      yield* node.answer(DEPLOY, accepted);
      const play = yield* HtmlPlay.make(Settings, { unitId: unit.id });
      yield* outlastRetries;
      yield* play
        .expect(words("The build arguments could not be read. A deploy keeps them as they are."))
        .toHaveCount(1);
      yield* play.type(textbox("Branch, tag, or commit"), "next");
      yield* save;
      yield* pass(400);
      const asked = yield* sent;
      assert.deepStrictEqual(asked, [
        {
          source: {
            kind: "git",
            repository,
            ref: "next",
            context: ".",
            dockerfile: "Dockerfile",
            integrationId: null,
          },
        },
      ]);
    }),
  );

  it.effect("moves to a Dockerfile of its own, and keeps the build arguments", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* serveUnit(unit);
      yield* serveGit(buildOf(first, { MODE: { value: "fast", secret: false } }));
      yield* node.answer(DEPLOY, accepted);
      const play = yield* HtmlPlay.make(Settings, { unitId: unit.id });
      yield* pass(200);
      yield* play.click(HtmlLocator.role("button", { name: "Dockerfile" }));
      yield* pass(200);
      yield* play.expect(textbox("Branch, tag, or commit")).toBeAbsent();
      const empty = yield* pill;
      assert.deepStrictEqual(empty, [{ name: "Source", verb: "Build and deploy", blocked: true }]);
      yield* play.fireElement(CodeHost, Locator.attr("data-slot", "code-editor"), "edited", {
        text: "FROM alpine:3.23\n",
      });
      yield* save;
      yield* pass(400);
      const asked = yield* sent;
      assert.deepStrictEqual(asked, [
        { source: { kind: "dockerfile", dockerfileContent: "FROM alpine:3.23\n" } },
      ]);
    }),
  );

  it.effect("keeps a Dockerfile draft through other tabs, a deploy and a late read", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* serveUnit(unit);
      yield* serveGit(buildOf(first, {}), 500);
      yield* node.answer(DEPLOY, accepted);
      const play = yield* HtmlPlay.make(Settings, { unitId: unit.id });
      const write = (text: string) =>
        play.fireElement(CodeHost, Locator.attr("data-slot", "code-editor"), "edited", { text });
      const pick = (name: string) => play.click(HtmlLocator.role("button", { name }));
      yield* outlastRetries;
      yield* pick("Image");
      const image = yield* pill;
      assert.deepStrictEqual(image, [{ name: "Source", verb: "Deploy", blocked: true }]);
      yield* pick("Dockerfile");
      yield* pass(200);
      yield* write("FROM alpine:3.23\n");
      yield* pick("Git repository");
      const saved = yield* pill;
      assert.isEmpty(saved);

      // Someone else deploys, and the arguments of that build are read this time.
      yield* serveGit(buildOf(second, { KEY: { value: null, secret: true } }));
      yield* node.rename("survival");
      yield* pass(400);
      yield* pick("Dockerfile");
      const later = yield* pill;
      assert.deepStrictEqual(later, [{ name: "Source", verb: "Build and deploy", blocked: false }]);
      yield* write("FROM alpine:3.24\n");
      yield* save;
      yield* pass(400);
      const asked = yield* sent;
      assert.deepStrictEqual(asked, [
        { source: { kind: "dockerfile", dockerfileContent: "FROM alpine:3.24\n" } },
      ]);
    }),
  );

  it.effect(
    "keeps a draft out of sight when its kind arrives, and through a deploy of one's own",
    () =>
      Effect.gen(function* () {
        const node = yield* TestNode;
        yield* serveUnit(unit);
        yield* node.answer(DEPLOY, accepted);
        const play = yield* HtmlPlay.make(Settings, { unitId: unit.id });
        const pick = (name: string) => play.click(HtmlLocator.role("button", { name }));
        yield* pass(200);
        yield* pick("Git repository");
        yield* play.type(textbox("Branch, tag, or commit"), "mine");
        yield* pick("Image");
        yield* play.type(textbox("Image"), "acme/web:2");
        yield* save;
        yield* pass(400);
        const image = { source: { kind: "image", image: "acme/web:2" } } as const;
        yield* serveSource(testSource({ ...image, deploy: deployOf({ state: "done" }) }));
        yield* node.rename("survival");
        yield* pass(400);
        const landed = yield* pill;
        assert.isEmpty(landed);

        yield* serveGit(buildOf(first, {}), 200, "theirs");
        yield* node.rename("creative");
        yield* pass(400);
        yield* play.expect(textbox("Branch, tag, or commit")).toHaveValue("mine");
        const arrived = yield* pill;
        assert.deepStrictEqual(arrived, [
          { name: "Source", verb: "Build and deploy", blocked: true },
        ]);
      }),
  );

  it.effect("lands a deploy that was left for another tab, and forgets a tab only looked at", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* serveUnit(unit);
      yield* node.answer(DEPLOY, accepted);
      const play = yield* HtmlPlay.make(Settings, { unitId: unit.id });
      const pick = (name: string) => play.click(HtmlLocator.role("button", { name }));
      yield* pass(200);
      yield* pick("Git repository");
      yield* pick("Image");
      yield* play.type(textbox("Image"), "acme/web:2");
      yield* save;
      yield* pass(400);
      yield* pick("Dockerfile");
      yield* pick("Image");
      const building = yield* pill;
      assert.isEmpty(building);
      yield* pick("Dockerfile");
      yield* pick("Git repository");
      const image = { source: { kind: "image", image: "acme/web:2" } } as const;
      yield* serveSource(testSource({ ...image, deploy: deployOf({ state: "done" }) }));
      yield* node.rename("survival");
      yield* pass(400);
      yield* pick("Image");
      yield* play.expect(textbox("Image")).toHaveValue("acme/web:2");
      const landed = yield* pill;
      assert.isEmpty(landed);

      yield* serveGit(buildOf(first, {}), 200, "theirs");
      yield* node.rename("creative");
      yield* pass(400);
      yield* play.expect(textbox("Branch, tag, or commit")).toHaveValue("theirs");
      const arrived = yield* pill;
      assert.isEmpty(arrived);
    }),
  );

  it.effect("waits for the arguments of a new build, and never shows the last ones for it", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* serveUnit(unit);
      yield* serveGit(buildOf(first, { MODE: { value: "fast", secret: false } }));
      const play = yield* HtmlPlay.make(Settings, { unitId: unit.id });
      yield* pass(200);
      yield* play.expect(textbox("Branch, tag, or commit")).toHaveCount(1);
      yield* serveGit(buildOf(second, {}));
      yield* node.answer(`GET /api/builds/${second}`, Effect.never);
      yield* node.rename("survival");
      yield* pass(400);
      yield* play.expect(textbox("Branch, tag, or commit")).toBeAbsent();
    }),
  );

  it.effect("stops an edit when someone else changed the build arguments", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* serveUnit(unit);
      yield* serveGit(buildOf(first, { MODE: { value: "fast", secret: false } }));
      const play = yield* HtmlPlay.make(Settings, { unitId: unit.id });
      yield* pass(200);
      yield* play.type(textbox("Branch, tag, or commit"), "next");
      const editing = yield* pill;
      assert.deepStrictEqual(editing, [
        { name: "Source", verb: "Build and deploy", blocked: false },
      ]);
      yield* serveGit(buildOf(second, { MODE: { value: "slow", secret: false } }), 200, "theirs");
      yield* node.rename("survival");
      yield* pass(400);
      const moved = yield* pill;
      assert.deepStrictEqual(moved, [{ name: "Source", verb: "Build and deploy", blocked: true }]);

      // Without an edit of one's own there is nothing to stop, so the form shows theirs.
      yield* play.type(textbox("Branch, tag, or commit"), "main");
      yield* pass(200);
      yield* play.expect(textbox("Branch, tag, or commit")).toHaveValue("theirs");
      const reverted = yield* pill;
      assert.isEmpty(reverted);
    }),
  );

  it.effect.each(["waiting", "halted", "running"] as const)(
    "says that an image runs only on a server with a container: %s",
    (observedState) =>
      Effect.gen(function* () {
        yield* serveUnit(unit);
        const Card = stageOf((h) => [
          SourceCard(h, {
            key: "source",
            props: {
              unit: { ...unit, observedState },
              orgId: testProject.organisationId,
              deploys: ALLOWED,
              undoing: false,
            },
          }),
        ]);
        const play = yield* HtmlPlay.make(Card, { unitId: unit.id });
        yield* pass(400);
        const runs = observedState === "running" ? 1 : 0;
        yield* play.expect(words("Runs now")).toHaveCount(runs);
        yield* play.expect(words("Next start")).toHaveCount(1 - runs);
      }),
  );
});
