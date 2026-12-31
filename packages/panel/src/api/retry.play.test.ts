import { Access, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Component, type View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";

import { at, bodyOf, orgId } from "../access/TestAccount.ts";
import { stageOf } from "../access/TestStage.ts";
import { AcceptInviteScreen } from "../account/AcceptInviteScreen.ts";
import { SavedLogs as SavedLogsNoDeps } from "../console/SavedLogs.ts";
import { ExpandAddress } from "../navigation/Navigation.ts";
import { BuildOutput as BuildOutputNoDeps } from "../projects/BuildOutput.ts";
import { projectsRecipesLayer } from "../projects/projectsRecipesApi.ts";
import { ShortLinkScreen as ShortLinkNoDeps } from "../shell/ShortLinkScreen.ts";
import { refusal, TestNode } from "./TestNode.ts";
import { outlastRetries, PanelTest, pass } from "./TestPanel.ts";
import { unitWith } from "./TestUnits.ts";
import { ReadRunLogs } from "./unitRuns.ts";

const SavedLogs = SavedLogsNoDeps.pipe(Component.provide(ReadRunLogs.layerLive));
const ShortLinkScreen = ShortLinkNoDeps.pipe(Component.provide(ExpandAddress.layer));
const BuildOutput = BuildOutputNoDeps.pipe(Component.provide(projectsRecipesLayer));

const unitId = unitWith().id;
const runId = Ids.RunId.make("run_3rjwbb");
const buildId = Ids.BuildId.make("bld_3rjwbb");
const tryAgain = HtmlLocator.role("button", { name: "Try again" });

const asksAgain = Effect.fn("asksAgain")(function* <const C extends View.Children<never>>(
  request: string,
  view: (h: Html.H<never>) => C,
  { status = 503, search = "" }: { readonly status?: number; readonly search?: string } = {},
) {
  const node = yield* TestNode;
  const asked = Effect.map(
    node.asked,
    (requests) => requests.filter((each) => each === request).length,
  );
  yield* node.answer(request, Effect.succeed(refusal(status, "Not now")));
  const play = yield* HtmlPlay.make(stageOf(view, { search }), {});
  yield* outlastRetries;
  const before = yield* asked;
  yield* play.click(tryAgain);
  yield* outlastRetries;
  const after = yield* asked;
  const each = status === 503 ? 4 : 1;
  assert.deepStrictEqual([before, after], [each, 2 * each]);
  return { node, play };
});

layer(PanelTest, { buildPerTest: true })("Try again", (it) => {
  it.effect("asks for the invite again, and shows it once the node answers", () =>
    Effect.gen(function* () {
      const request = "GET /api/invites/preview";
      const { node, play } = yield* asksAgain(
        request,
        (h) => [AcceptInviteScreen(h, { key: "invite", props: { signedIn: false } })],
        { search: "?code=abc" },
      );
      yield* node.answer(
        request,
        bodyOf(Access.InvitePreview, {
          organisationName: "Xpdustry",
          roleName: "Viewer",
          scope: Access.orgScope(orgId),
          scopeName: "Xpdustry",
          expiresAt: at("30"),
        }),
      );
      yield* play.click(tryAgain);
      yield* pass(20);
      yield* play.expect(tryAgain).toBeAbsent();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Create account and join" }))
        .toHaveCount(1);
    }),
  );

  it.effect("asks for a short link again", () =>
    asksAgain("GET /api/links/unit/3rjwbb", (h) => [
      ShortLinkScreen(h, {
        key: "link",
        props: { source: "/servers/3rjwbb", kind: "unit", code: "3rjwbb", rest: "" },
      }),
    ]),
  );

  it.effect("asks for a run's saved logs again", () =>
    asksAgain(`GET /api/units/${unitId}/runs/${runId}/logs`, (h) => [
      SavedLogs(h, {
        key: "logs",
        props: { unitId, runId },
        slots: { start: null, detail: null },
      }),
    ]),
  );

  it.effect("asks for a build's output again", () =>
    asksAgain(
      `GET /api/builds/${buildId}/log`,
      (h) => [BuildOutput(h, { key: "build", props: { buildId, live: false } })],
      { status: 403 },
    ),
  );

  it.effect("offers a way home when a short link's server is gone", () =>
    Effect.gen(function* () {
      const node = yield* TestNode;
      yield* node.answer("GET /api/links/unit/zzzzzz", Effect.succeed(refusal(404, "Not found")));
      const play = yield* HtmlPlay.make(
        stageOf((h) => [
          ShortLinkScreen(h, {
            key: "link",
            props: { source: "/servers/zzzzzz", kind: "unit", code: "zzzzzz", rest: "" },
          }),
        ]),
        {},
      );
      yield* pass(40);
      yield* play.expect(HtmlLocator.role("heading", { name: "Page not found" })).toHaveCount(1);
      yield* play
        .expect(HtmlLocator.role("link", { name: "Go home" }))
        .toHaveAttribute("href", "/");
      yield* play.expect(tryAgain).toBeAbsent();
    }),
  );
});
