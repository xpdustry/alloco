import * as NodeUtil from "node:util";

import { Access, Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";

import { unitWith } from "../api/TestUnits.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { paths, ServerOrigin } from "../navigation/routes.ts";
import { EMPTY_SERVER } from "./createServerDraft.ts";
import { CreateServerMessage, CreateServerScreenNoDeps } from "./CreateServerScreen.ts";
import { KeepServerDraft, ReadServerDraft } from "./keptServerDraft.ts";
import { CreateServer } from "./projectsRecipesApi.ts";
import { orgChecks, projectChecks } from "./serverWizard.ts";

const cursor = "boot:1";
const createdAt = DateTime.makeUnsafe("2026-12-01T12:00:00Z");
const unit = unitWith({ name: "web" });
const { projectId } = unit;
const orgId = Ids.OrgId.make("org_3rjwbb");

const organisation = Access.Organisation.make({
  id: orgId,
  name: "Fake Games",
  budget: { cpuMillis: null, memoryMiB: null, diskMiB: null },
  recipePolicy: { recipesOnly: false, allowedRecipeIds: null },
  portRanges: [],
  revision: 1,
  createdAt,
});

const project = {
  id: projectId,
  organisationId: orgId,
  name: "games",
  look: null,
  subnet: "10.0.0.0/24",
  revision: 1,
  createdAt,
};

const allow = { status: "allow", reason: null, missing: [], extendUrl: null } as const;
const answersFor = (checks: Readonly<Record<string, Access.Check>>) => ({
  cursor,
  answers: Object.values(checks).map((check) => ({ check, decision: allow })),
});

const wizard = Effect.map(
  Story.make(CreateServerScreenNoDeps, { projectId, origin: ServerOrigin.Blank() }),
  (story) =>
    story
      .resolve(ReadServerDraft, null)
      .loaded("project", { cursor, project })
      .loaded("org", { cursor, organisation })
      .loaded("recipes", { cursor, recipes: [] })
      .loaded("volumes", { cursor, volumes: [] })
      .loaded("access", answersFor(projectChecks(projectId)))
      .loaded("orgAccess", answersFor(orgChecks(orgId)))
      .loaded("fleet", {
        cursor,
        canCreateProject: true,
        projects: [{ project, canCreate: true, canCustomize: true, canDelete: true, units: [] }],
      })
      .loaded("ports", { params: { projectId } }, { cursor, ports: [] })
      .keepPending("usage")
      .keepPending("shares")
      .keepPending("newest")
      .keepPending("usable"),
);

const next = CreateServerMessage.ClickedNext();
const create = CreateServerMessage.ClickedCreate();
const kept = undefined;

const reviewed = Effect.map(wizard, (story) =>
  story
    .send(CreateServerMessage.PickedImage())
    .resolve(KeepServerDraft, kept)
    .send(
      CreateServerMessage.Edited({
        patch: {
          image: "nginx:1.27",
          name: "web",
          variables: [{ id: 1, key: "TOKEN", value: Redacted.make("s3cret"), secret: true }],
        },
      }),
    )
    .resolve(KeepServerDraft, kept)
    .send(next)
    .send(next)
    .send(next),
);

const refused = { title: "Conflict", detail: "The disk is full.", requestId: null, status: 409 };

describe("CreateServerScreen", () => {
  it.effect("stops at a step until it is valid", () =>
    Effect.gen(function* () {
      const story = yield* wizard;
      story.send(CreateServerMessage.PickedImage()).resolve(KeepServerDraft, kept).send(next);
      assert.strictEqual(story.model.step, "basics");
      story
        .send(CreateServerMessage.Edited({ patch: { image: "nginx:1.27", name: "web" } }))
        .resolve(KeepServerDraft, kept)
        .send(next);
      assert.strictEqual(story.model.step, "resources");
    }),
  );

  it.effect("starts from the draft that this tab kept", () =>
    Effect.gen(function* () {
      const draft = { ...EMPTY_SERVER, image: "nginx:1.27", name: "web" };
      const story = yield* Story.make(CreateServerScreenNoDeps, {
        projectId,
        origin: ServerOrigin.Blank(),
      });
      story.resolve(ReadServerDraft, draft).keepPending("project").keepPending("volumes");
      story.keepPending("access");
      assert.deepInclude(story.model, { restored: true, draft });
    }),
  );

  it.effect("creates the server once, with its secrets kept out of the command's log", () =>
    Effect.gen(function* () {
      const story = yield* reviewed;
      assert.strictEqual(story.model.step, "review");
      story.send(create).keepPending(CreateServer).send(create).expectExact(CreateServer);
      assert.notInclude(NodeUtil.inspect(story.pending[0]?.command.args, { depth: 9 }), "s3cret");
      story
        .send(CreateServerMessage.Edited({ patch: { name: "late" } }))
        .resolve(CreateServer, { unit, operationId: null })
        .resolve(KeepServerDraft, kept)
        .expectExact(OpenPath);
      assert.deepInclude(story.pending[0]?.command.args, { to: paths.server(unit.id) });
      story.resolve(OpenPath, undefined);
    }),
  );

  it.effect("keeps what was entered when the node refuses the server", () =>
    Effect.gen(function* () {
      const story = yield* reviewed;
      const { draft } = story.model;
      story.send(create).fail(CreateServer, refused);
      assert.deepInclude(story.model, { draft, pending: false, problem: refused });
      story
        .send(CreateServerMessage.Edited({ patch: { name: "web-2" } }))
        .resolve(KeepServerDraft, kept);
      assert.isNull(story.model.problem);
    }),
  );

  it.effect("returns to the form of a server whose setup was undone", () =>
    Effect.gen(function* () {
      const story = yield* reviewed;
      const { draft } = story.model;
      const operationId = Ids.OperationId.make("op_3rjwbb");
      story.send(create).resolve(CreateServer, { unit, operationId });
      assert.deepEqual(story.model.setup, { unitId: unit.id, operationId, name: "web" });
      story.resolve(KeepServerDraft, kept).send(CreateServerMessage.ReturnedToForm());
      assert.deepInclude(story.model, { setup: null, draft });
      assert.deepInclude(story.pending[0]?.command.args, { draft });
      story.resolve(KeepServerDraft, kept);
    }),
  );

  it.effect("keeps a custom image's settings when it is picked again", () =>
    Effect.gen(function* () {
      const story = yield* wizard;
      const pick = CreateServerMessage.PickedImage();
      story
        .send(pick)
        .resolve(KeepServerDraft, kept)
        .send(CreateServerMessage.Edited({ patch: { name: "charts", image: "grafana/grafana" } }))
        .resolve(KeepServerDraft, kept)
        .send(CreateServerMessage.ClickedBack())
        .send(pick)
        .resolve(KeepServerDraft, kept);
      assert.deepInclude(story.model.draft, { name: "charts", image: "grafana/grafana" });
    }),
  );

  it.effect("moves focus to the row that takes a removed one's place", () =>
    Effect.gen(function* () {
      const story = yield* reviewed;
      story
        .send(CreateServerMessage.RemovedRow({ list: "variables", id: 1 }))
        .resolve(KeepServerDraft, kept)
        .resolve(HtmlCommand.Focus, { found: true });
      assert.deepEqual(story.model.draft.variables, []);
    }),
  );
});
