/** `alloco overview` answers what alloco_overview does; a list takes its project either way. */
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import { EXIT } from "./CliErrors.ts";
import {
  alloco,
  CURSOR,
  node,
  OPERATION,
  operationAt,
  PROJECT,
  parsed,
  unitJson,
  UNIT,
} from "./TestApi.ts";

/** The operation `operationAt` reads, as a list carries it. */
const read = operationAt(OPERATION, "needs_attention").json;
const stuck = Predicate.hasProperty(read, "operation") ? read.operation : undefined;

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const AT = "2026-12-06T12:00:00.000Z";

const ORGANISATION = {
  id: ORG,
  name: "friends",
  budget: { cpuMillis: null, memoryMiB: null, diskMiB: null },
  recipePolicy: { recipesOnly: true, allowedRecipeIds: null },
  portRanges: [],
  revision: 2,
  createdAt: AT,
};

const SURVIVAL = {
  id: PROJECT,
  organisationId: ORG,
  name: "survival",
  look: null,
  subnet: "10.80.0.0/24",
  revision: 1,
  createdAt: AT,
};

/** A node holding one organisation, one project and one server that crashed and wants to run. */
const fake = () =>
  node(({ method, path }) => {
    if (method !== "GET") return undefined;
    const answers: Readonly<Record<string, unknown>> = {
      "/v1/orgs": { cursor: CURSOR, organisations: [ORGANISATION] },
      [`/v1/orgs/${ORG}/fleet`]: {
        cursor: CURSOR,
        canCreateProject: true,
        projects: [
          {
            project: SURVIVAL,
            canCreate: true,
            canCustomize: true,
            units: [
              {
                id: UNIT,
                projectId: PROJECT,
                name: "web",
                kind: "app",
                recipeId: null,
                limits: unitJson(3).limits,
                wantedState: "running",
                observedState: "halted",
                runtime: { cause: "Crashed 5 times in a row.", runId: null },
                icon: null,
                setup: null,
              },
            ],
          },
        ],
      },
      [`/v1/projects/${PROJECT}/units`]: { cursor: CURSOR, units: [unitJson(3)] },
      [`/v1/projects/${PROJECT}/volumes`]: { cursor: CURSOR, volumes: [] },
      "/v1/operations?state=needs_attention": {
        cursor: CURSOR,
        operations: [stuck],
        nextBefore: null,
      },
      "/v1/operations?state=running": { cursor: CURSOR, operations: [], nextBefore: null },
      [`/v1/orgs/${ORG}/integrations`]: { cursor: CURSOR, integrations: [] },
      "/v1/alerts?state=open&limit=200": { cursor: CURSOR, alerts: [], nextBefore: null },
    };
    const json = answers[path];
    return json === undefined ? undefined : { status: 200, json };
  });

describe("cli/Overview", () => {
  it.effect("lists each organisation, project and server with its ID, and what needs a look", () =>
    Effect.gen(function* () {
      const seen = fake();
      const shown = yield* alloco(["overview"], seen);
      assert.strictEqual(
        shown.code,
        EXIT.ok,
        Arr.join([...shown.err, ...Arr.map(seen.sent, (sent) => sent.path)], "\n"),
      );
      assert.deepStrictEqual(shown.out, [
        `${ORG}  friends  (recipes only)`,
        `  ${PROJECT}  survival`,
        "    UNIT                            NAME  KIND  STATE",
        `    ${UNIT}  web   app   halted, wants running: Crashed 5 times in a row.`,
        `needs attention: ${OPERATION} (files.extract)`,
      ]);
      const json = yield* parsed((yield* alloco(["overview", "--json"], fake())).out[0]);
      assert.deepNestedInclude(json, {
        "organisations[0].projects[0].units[0].id": UNIT,
        "organisations[0].dnsIntegrations": [],
        openAlerts: { count: 0, critical: 0, more: false },
      });
    }),
  );

  it.effect("takes a list's project as its argument too, as people keep typing it", () =>
    Effect.gen(function* () {
      for (const command of ["unit", "volume"]) {
        const shown = yield* alloco([command, "list", PROJECT], fake());
        assert.strictEqual(shown.code, EXIT.ok, Arr.join(shown.err, "\n"));
        const flagged = yield* alloco([command, "list", "--project", PROJECT], fake());
        assert.deepStrictEqual(shown.out, flagged.out);
      }
      const two = yield* alloco(
        ["unit", "list", PROJECT, "--project", "prj_01m83gn9e8ef7bz15dxksj99sw"],
        fake(),
      );
      assert.strictEqual(two.code, EXIT.invalid);
      const none = yield* alloco(["unit", "list"], fake());
      assert.strictEqual(none.code, EXIT.invalid);
      assert.include(none.err, "error: missing <project> (or --project)");
    }),
  );
});
