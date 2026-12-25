/**
 * A server's files render its project's variables, so naming one in a managed file or a managed
 * key takes the project's rights too: rights on the server alone never put a project secret, or a
 * project value hidden from its settings, into a file they can read.
 */
import { Access } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Forbidden } from "#access/AccessErrors.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Projects } from "#catalog/ProjectService.ts";
import { Units } from "#catalog/UnitService.ts";
import { Variables } from "#catalog/VariableService.ts";
import { KeyPatches } from "#storage/KeyPatches.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import * as TestStore from "#store/TestStore.ts";

import * as TestLifecycle from "./TestLifecycle.ts";

const isForbidden = Schema.is(Forbidden);

/** Where a refused call lacked rights, or how it ended otherwise. */
const lacking = <A, E extends { readonly _tag: string }, R>(call: Effect.Effect<A, E, R>) =>
  call.pipe(
    Effect.as("saved"),
    Effect.catch((error) =>
      Effect.succeed(
        isForbidden(error)
          ? Arr.join(
              Arr.map(error.missing, (right) =>
                right.kind === "permission" ? `${right.permission}@${right.scope}` : right.kind,
              ),
              ",",
            )
          : error._tag,
      ),
    ),
  );

layer(TestStore.platform, { buildPerTest: true })("project variables in a server's files", (it) => {
  it.effect("take the project's rights, even under a server variable of the same name", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const project = yield* (yield* Projects).create(world.admin, world.org, {
          name: "games",
        });
        const unit = yield* (yield* Units).create(world.admin, project.id, {
          name: "paper",
          kind: "game",
        });
        const variables = yield* Variables;
        yield* variables.edit(world.admin, { kind: "project", id: project.id }, [
          { op: "set", key: "DB_PASSWORD", kind: "secret", value: "hunter2" },
          { op: "set", key: "DB_HOST", kind: "value", value: "db.internal" },
        ]);
        yield* variables.edit(world.admin, { kind: "unit", id: unit.id }, [
          { op: "set", key: "RCON_PASSWORD", kind: "secret", value: "rcon" },
        ]);
        const scoped = yield* TestAccess.agent(world.admin, [
          { scope: Access.unitScope(unit.id), roleId: Access.OWNER_ROLE_ID },
        ]);
        const files = yield* ManagedFiles;
        const patches = yield* KeyPatches;
        const file = (content: string) =>
          files.create(scoped, unit.id, { target: "/etc/x", content });
        const key = (value: string) =>
          patches.set(scoped, unit.id, {
            target: "/data/server.properties",
            format: "properties",
            entries: [{ key: "motd", value }],
          });
        const theProject = Access.projectScope(project.id);

        const secret = yield* lacking(file("db={{DB_PASSWORD}}\n"));
        assert.include(secret, `@${theProject}`, "a project secret takes the project's rights");
        const plain = yield* lacking(file("db={{DB_HOST}}\n"));
        assert.include(plain, `@${theProject}`, "so does a project value");
        const patched = yield* lacking(key("{{DB_HOST}}"));
        assert.include(patched, `@${theProject}`, "in a managed key as well");

        yield* variables.edit(world.admin, { kind: "unit", id: unit.id }, [
          { op: "set", key: "DB_PASSWORD", kind: "value", value: "local" },
        ]);
        const shadowed = yield* lacking(file("db={{DB_PASSWORD}}\n"));
        assert.include(shadowed, `@${theProject}`, "the server's settings could drop its own");

        const own = yield* lacking(file("rcon={{RCON_PASSWORD}} {{ALLOCO_SERVER}}\n"));
        assert.strictEqual(own, "saved", "the server's own names take the server's rights");
        const builtin = yield* lacking(key("{{ALLOCO_SERVER}} server"));
        assert.strictEqual(builtin, "saved");
        const admin = yield* lacking(
          files.create(world.admin, unit.id, { target: "/etc/y", content: "{{DB_HOST}}\n" }),
        );
        assert.strictEqual(admin, "saved", "the project's own members still may");
      }),
    ),
  );
});
