/**
 * A command that edits names the revision it was based on: the one given, or the one it reads
 * right before. Refused as stale, it says so and does not retry.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { EXIT } from "./CliErrors.ts";
import { alloco, CURSOR, node } from "./TestApi.ts";

const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";
const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";

const project = (revision: number, name = "main") => ({
  id: PROJECT,
  organisationId: ORG,
  name,
  subnet: "10.80.0.0/24",
  revision,
  createdAt: "2026-11-23T10:00:00.000Z",
});

const STALE = {
  type: "https://alloco.dev/problems/conflict",
  title: "Request conflicts with the current state",
  status: 409,
  code: "stale_revision",
  detail: "The project changed (revision 5, requested 4). Reload and retry.",
};

/** A node reading the project at revision 4 and answering a rename with `renamed`. */
const reading = (renamed: { readonly status: number; readonly json: unknown }) =>
  node(({ method }) =>
    method === "GET" ? { status: 200, json: { cursor: CURSOR, project: project(4) } } : renamed,
  );

const calls = (fake: ReturnType<typeof node>) =>
  Arr.map(fake.sent, ({ method, path, body }) => ({ method, path, body }));

const RENAME = ["project", "rename", PROJECT, "arena"];
const PATH = `/v1/projects/${PROJECT}`;

describe("cli/api revisions", () => {
  it.effect("reads what it edits when no revision is given, and sends what it read", () =>
    Effect.gen(function* () {
      const fake = reading({ status: 200, json: project(5, "arena") });
      const ran = yield* alloco(RENAME, fake);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(calls(fake), [
        { method: "GET", path: PATH, body: undefined },
        { method: "PATCH", path: PATH, body: { name: "arena", revision: 4 } },
      ]);
    }),
  );

  it.effect("sends the revision given, without reading", () =>
    Effect.gen(function* () {
      const fake = reading({ status: 200, json: project(3, "arena") });
      yield* alloco([...RENAME, "--revision", "2"], fake);
      assert.deepStrictEqual(calls(fake), [
        { method: "PATCH", path: PATH, body: { name: "arena", revision: 2 } },
      ]);
    }),
  );

  it.effect("says a stale edit was refused, and does not retry it", () =>
    Effect.gen(function* () {
      const fake = reading({ status: 409, json: STALE });
      const ran = yield* alloco(RENAME, fake);
      assert.strictEqual(ran.code, EXIT.conflict);
      assert.include(ran.err.join("\n"), "code: stale_revision");
      assert.strictEqual(fake.sent.filter((one) => one.method === "PATCH").length, 1);
    }),
  );
});
