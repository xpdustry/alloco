import { Access, Catalog, Ids, Pins } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Component, Subscription, type View } from "effect/ui";
import { Html } from "effect/ui/html";

import { LiveEvents } from "../../api/LiveEvents.ts";
import { CheckAccess, GetNodeIdentity, GetOrganisation } from "../../api/sharedQueries.ts";
import { refusal, TestNode } from "../../api/TestNode.ts";
import { pass } from "../../api/TestPanel.ts";
import { PanelLive } from "../../api/TestPanel.ts";
import { unitWith } from "../../api/TestUnits.ts";
import { backupsOpsAlertsHistoryLayer } from "../../backups/backupsOpsAlertsHistoryLayer.ts";
import { LogWrapping } from "../../node/logWrapping.ts";
import { PanelThemes } from "../../ui/panelTheme.ts";
import { Toaster } from "../../ui/toasts.ts";
import { type ShellKind, Viewport } from "../../ui/Viewport.ts";
import { AccountOrgNodeClient, GetSystemUpdate, ListTokens } from "./accountOrgNodeApi.ts";
import { PageAddress } from "./pageAddress.ts";
import { at, bodyOf, cursor, orgId, testMe, testOrg, testToken } from "./TestAccount.ts";

const browser = (search: string) =>
  Layer.mergeAll(
    Layer.succeed(PanelThemes, { current: Stream.make("obsidian"), pick: () => Effect.void }),
    Layer.succeed(LogWrapping, { current: Stream.make(false), save: () => Effect.void }),
    Layer.succeed(PageAddress, {
      read: Effect.succeed({ search, hash: "" }),
      hashes: Stream.never,
      dropHash: Effect.void,
    }),
  );

const shellReads = Layer.mergeAll(
  CheckAccess.layerLive,
  GetOrganisation.layerLive,
  GetNodeIdentity.layerLive,
  GetSystemUpdate.layerLive,
  ListTokens.layerLive,
).pipe(Layer.provide(AccountOrgNodeClient.layer), Layer.provideMerge(PanelLive));

export const stageOf = <const C extends View.Children<never>>(
  view: (h: Html.H<never>) => C,
  { shell = "desktop", search = "" }: { readonly shell?: ShellKind; readonly search?: string } = {},
) =>
  Html.component({
    name: "Stage",
    model: Schema.Struct({}),
    message: Schema.Never,
  })
    .make({
      init: () => ({}),
      update: ($) => $.model,
      subscriptions: () => [
        Subscription.make(
          "live",
          Stream.unwrap(Effect.map(LiveEvents, ({ follow }) => follow)).pipe(Stream.drain),
        ),
      ],
      view: (h) => Viewport(h, { props: { initial: shell }, view: () => Toaster(h, view(h)) }),
    })
    .pipe(
      Component.provide([
        backupsOpsAlertsHistoryLayer.pipe(Layer.provideMerge(shellReads)),
        browser(search),
      ]),
    );

const projectId = Ids.ProjectId.make("prj_3rjwbb");

const testProject = Catalog.Project.make({
  id: projectId,
  organisationId: orgId,
  name: "Games",
  look: null,
  subnet: "10.0.0.0/24",
  revision: 1,
  createdAt: at("01"),
});

export const testRole = (changes: Partial<Access.Role> = {}): Access.Role => ({
  id: Access.VIEWER_ROLE_ID,
  organisationId: null,
  name: "Viewer",
  permissions: ["status.read"],
  builtIn: true,
  revision: 1,
  holders: 0,
  ...changes,
});

const allowed = { status: "allow", reason: null, missing: [], extendUrl: null } as const;

export const answerReads = Effect.gen(function* () {
  const node = yield* TestNode;
  yield* node.answer("GET /v1/me", bodyOf(Access.Me, testMe()));
  yield* node.answer(
    "GET /v1/orgs",
    bodyOf(Access.OrganisationList, { cursor, organisations: [testOrg] }),
  );
  yield* node.answer(
    `GET /v1/orgs/${orgId}/projects`,
    bodyOf(Catalog.ProjectList, { cursor, projects: [testProject] }),
  );
  yield* node.answer(
    `GET /v1/projects/${projectId}/units`,
    bodyOf(Catalog.UnitList, { cursor, units: [unitWith()] }),
  );
  yield* node.answer(
    `GET /v1/orgs/${orgId}/roles`,
    bodyOf(Access.RoleList, { cursor, roles: [testRole()] }),
  );
  yield* node.answer("GET /v1/node/roles", bodyOf(Access.RoleList, { cursor, roles: [] }));
  yield* node.answer(
    "POST /v1/checks",
    bodyOf(Access.CheckResult, { cursor, decisions: Array.from({ length: 100 }, () => allowed) }),
  );
  yield* node.answer(
    "GET /v1/me/tokens",
    bodyOf(Access.TokenList, {
      cursor,
      tokens: [
        testToken(),
        testToken({ id: Ids.TokenId.make("tok_4rjwbb"), name: "ci", lastUsedAt: at("02") }),
      ],
    }),
  );
  yield* node.answer("GET /v1/me/sessions", bodyOf(Access.SessionList, { cursor, sessions: [] }));
  yield* node.answer(
    "GET /v1/me/pins",
    bodyOf(Pins.PinList, {
      cursor,
      projects: [projectId],
      files: [
        { unitId: unitWith().id, path: "/data/a.txt" },
        { unitId: unitWith().id, path: "/data/b.txt" },
      ],
    }),
  );
  return node;
});

export const refuseRefresh = Effect.fn("refuseRefresh")(function* (read: string) {
  const node = yield* TestNode;
  yield* node.answer(read, Effect.succeed(refusal(503, "The node is starting")));
  yield* node.answer("GET /v1/events", Effect.succeed(refusal(403, "Not allowed")));
  yield* node.cutEvents;
  yield* pass(60, "50 millis");
});
