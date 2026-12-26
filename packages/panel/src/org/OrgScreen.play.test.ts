import { Access, Ids } from "@alloco/contract";
import { assert, layer, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import {
  at,
  bodyOf,
  createdBody,
  cursor,
  orgId,
  personId,
  testOrg,
} from "../account/shared/TestAccount.ts";
import { answerReads, refuseRefresh, stageOf, testRole } from "../account/shared/TestStage.ts";
import { refusal } from "../api/TestNode.ts";
import { PanelTest, pass } from "../api/TestPanel.ts";
import { type OrgTab } from "../navigation/routes.ts";
import { UnsavedForms } from "../ui/UnsavedForms.ts";
import { OrgScreen } from "./OrgScreen.ts";

const screen = (tab: OrgTab, roleId: Ids.RoleId | null = null) =>
  stageOf((h) => [OrgScreen(h, { key: "org", props: { orgId, tab, roleId } })]);

const scope = Access.orgScope(orgId);
const builderId = Ids.RoleId.make("rol_3rjwbb");
const builder = testRole({
  id: builderId,
  organisationId: orgId,
  name: "Builder",
  permissions: ["status.read"],
  builtIn: false,
  revision: 2,
});

const membership = (id: string, person: string, username: string): Access.Membership => ({
  id: Ids.MembershipId.make(id),
  person: { id: Ids.PersonId.make(person), username, disabled: false },
  roleId: Access.VIEWER_ROLE_ID,
  scope,
  createdAt: at("01"),
});

const members = (memberships: ReadonlyArray<Access.Membership>) =>
  bodyOf(Access.MembershipList, {
    cursor,
    memberships,
    roles: [testRole()],
    places: [{ scope, kind: "org", orgId, projectId: null, path: ["Xpdustry"] }],
  });

const ada = membership("mem_4rjwbb", "per_4rjwbb", "ada");
const me = membership("mem_3rjwbb", personId, "finley");

const answerOrg = Effect.gen(function* () {
  const node = yield* answerReads;
  yield* node.answer(
    `GET /v1/orgs/${orgId}`,
    bodyOf(Access.OrganisationSnapshot, { cursor, organisation: testOrg }),
  );
  yield* node.answer(
    `GET /v1/orgs/${orgId}/roles`,
    bodyOf(Access.RoleList, { cursor, roles: [testRole(), builder] }),
  );
  yield* node.answer("GET /v1/memberships", members([me, ada]));
  yield* node.answer(
    `GET /v1/orgs/${orgId}/invites`,
    bodyOf(Access.InviteList, { cursor, invites: [] }),
  );
  return node;
});

const button = (name: string | RegExp) => HtmlLocator.role("button", { name });

layer(PanelTest, { buildPerTest: true })("OrgScreen", (it) => {
  it.effect("removes a member once it is confirmed", () =>
    Effect.gen(function* () {
      const node = yield* answerOrg;
      const removed = `DELETE /v1/memberships/${ada.id}`;
      yield* node.answer(removed, Effect.succeed({ status: 204, body: "" }));
      const play = yield* HtmlPlay.make(screen("members"), {});
      yield* pass(100);
      yield* play.click(button(/^ada/u));
      yield* pass(20);
      yield* play.click(button("Manage ada's access here"));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Remove access…" }));
      const before = yield* node.asked;
      assert.notInclude(before, removed);
      yield* node.answer("GET /v1/memberships", members([me]));
      yield* play.click(button(/Remove/u).pipe(Locator.inside(HtmlLocator.role("alertdialog"))));
      yield* pass(100);
      const after = yield* node.asked;
      assert.include(after, removed);
      yield* play.expect(button(/^ada/u)).toBeAbsent();
      yield* play.expect(button(/^finley/u)).toHaveCount(1);
    }),
  );

  it.effect("shows an invite's link once it is created", () =>
    Effect.gen(function* () {
      vi.stubGlobal("location", { origin: "https://panel.test" });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const node = yield* answerOrg;
      yield* node.answer(
        "POST /v1/invites",
        createdBody(Access.InviteCreated, {
          code: "one-use-code",
          invite: {
            id: Ids.InviteId.make("inv_3rjwbb"),
            organisationId: orgId,
            roleId: Access.VIEWER_ROLE_ID,
            scope,
            createdBy: personId,
            createdAt: at("01"),
            expiresAt: at("08"),
            state: "pending",
            usedBy: null,
          },
        }),
      );
      const play = yield* HtmlPlay.make(screen("members"), {});
      yield* pass(100);
      yield* play.click(button("Invite"));
      yield* pass(20);
      yield* play.click(button("Create invite link"));
      yield* pass(40);
      yield* play.expect(Locator.text(/one-use-code/u)).toHaveCount(1);
    }),
  );

  it.effect("keeps the members on screen while the node refuses to refresh them", () =>
    Effect.gen(function* () {
      yield* answerOrg;
      const play = yield* HtmlPlay.make(screen("members"), {});
      yield* pass(100);
      yield* refuseRefresh("GET /v1/memberships");
      yield* play.expect(button(/^ada/u)).toHaveCount(1);
      yield* play.expect(Locator.text(/Could not refresh/u)).toHaveCount(1);
    }),
  );

  it.effect("keeps an edited name after a refusal", () =>
    Effect.gen(function* () {
      const node = yield* answerOrg;
      const update = `PATCH /v1/orgs/${orgId}`;
      yield* node.answer(update, Effect.succeed(refusal(503, "The node is starting")));
      const play = yield* HtmlPlay.make(screen("settings"), {});
      yield* pass(100);
      const name = HtmlLocator.role("textbox", { name: "Name" });
      yield* play.type(name, "Xpdustry EU");
      yield* pass(5);

      const { save } = yield* UnsavedForms;
      yield* save(null);
      yield* pass(20);
      yield* play.expect(Locator.text(/temporarily unreachable/u)).toHaveCount(1);
      yield* play.expect(name).toHaveValue("Xpdustry EU");

      const renamed = { ...testOrg, name: "Xpdustry EU", revision: 2 };
      yield* node.answer(update, bodyOf(Access.Organisation, renamed));
      yield* node.answer(
        `GET /v1/orgs/${orgId}`,
        bodyOf(Access.OrganisationSnapshot, { cursor, organisation: renamed }),
      );
      yield* save(null);
      yield* pass(100);
      yield* play.expect(Locator.text(/temporarily unreachable/u)).toBeAbsent();
      yield* play.expect(name).toHaveValue("Xpdustry EU");
    }),
  );

  it.effect("saves the permissions ticked in a custom role", () =>
    Effect.gen(function* () {
      const node = yield* answerOrg;
      const update = `PATCH /v1/orgs/${orgId}/roles/${builderId}`;
      yield* node.answer(update, bodyOf(Access.Role, { ...builder, revision: 3 }));
      const play = yield* HtmlPlay.make(screen("roles", builderId), {});
      yield* pass(100);
      yield* play.expect(HtmlLocator.role("dialog")).toHaveAccessibleName("Builder");
      yield* play.click(button("Unfold all"));
      yield* pass(5);
      yield* play.click(HtmlLocator.role("treeitem", { name: /^View console and logs/u }));
      yield* play.click(button("Save changes"));
      yield* pass(60);
      const asked = yield* node.asked;
      assert.include(asked, update);
    }),
  );
});
