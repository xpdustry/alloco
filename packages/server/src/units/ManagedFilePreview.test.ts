import { Access, type Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Organisations } from "#access/Organisations.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Projects } from "#catalog/Projects.ts";
import { Units } from "#catalog/Units.ts";
import { Variables } from "#catalog/Variables.ts";
import { Domains } from "#domains/Domains.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import { MAX_MANAGED_FILE_BYTES, SECRET_MASK } from "#storage/Templates.ts";
import * as TestStore from "#store/TestStore.ts";

import * as TestLifecycle from "./TestLifecycle.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

const RECIPE = `
slug: web-game
name: Web game
runtime:
  image: registry.example/paper@sha256:abc
  user: { uid: 1000, gid: 1000 }
  cmd: [java, -jar, paper.jar]
  workingDir: /data
volumes:
  - { name: world, target: /data }
ports:
  - { name: game-web, containerPort: 8080, protocol: tcp }
  - { name: query, containerPort: 25565, protocol: udp }
variables:
  JOIN_PASSWORD: { secret: true }
  OWNER: { required: true }
install:
  - name: Download
    shell: { script: "echo installing" }
`;

/** A server of `RECIPE`, its web port published behind a domain, with variables of both scopes. */
const arena = Effect.fn("arena")(function* (world: TestLifecycle.World) {
  const project = yield* (yield* Projects).create(world.admin, world.org, { name: "games" });
  yield* (yield* Organisations).addPortRange(world.admin, world.org, {
    fromPort: 30_000,
    toPort: 30_100,
  });
  const units = yield* Units;
  const unit = yield* units.create(world.admin, project.id, {
    name: "arena",
    kind: "game",
    limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 256 },
  });
  const web = yield* units.addPort(world.admin, unit.id, {
    containerPort: 8080,
    protocol: "tcp",
    http: true,
    hostPort: 30_080,
  });
  yield* units.addPort(world.admin, unit.id, { containerPort: 25_565, protocol: "udp" });
  yield* (yield* Domains).claim(world.admin, unit.id, {
    portId: web.id,
    hostname: "play.example.com",
  });
  const revision = yield* TestLifecycle.recipeRevision(RECIPE);
  yield* TestLifecycle.desire(unit.id, revision);
  const variables = yield* Variables;
  yield* variables.edit(world.admin, { kind: "project", id: project.id }, [
    { op: "set", key: "REGION", kind: "value", value: "eu-west" },
    { op: "set", key: "MOTD", kind: "value", value: "project loses" },
    { op: "set", key: "SHARED_KEY", kind: "secret", value: "shared-hunter2" },
  ]);
  yield* variables.edit(world.admin, { kind: "unit", id: unit.id }, [
    { op: "set", key: "MOTD", kind: "value", value: "server wins" },
    { op: "set", key: "RCON_PASSWORD", kind: "secret", value: "hunter2" },
  ]);
  return { unit: unit.id, project: project.id };
});

const previewAs = (principal: TestLifecycle.World["admin"], unit: Ids.UnitId, content: string) =>
  Effect.flatMap(ManagedFiles, (files) => files.preview(principal, unit, content));

layer(TestStore.platform, { buildPerTest: true })("units/ManagedFilePreview", (it) => {
  it.effect("shows a draft as the next start writes it, saving nothing", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const { unit } = yield* arena(world);
        const files = yield* ManagedFiles;
        const content =
          "motd={{MOTD}}\nregion={{REGION}}\nname={{ALLOCO_SERVER}}\nport={{ALLOCO_PORT_GAME_WEB}}\nurl={{ALLOCO_URL}}\njoin={{JOIN_PASSWORD}}\nliteral=\\{{MOTD}}\n";

        const before = yield* files.list(world.admin, unit);
        const shown = yield* previewAs(world.admin, unit, content);
        const after = yield* files.list(world.admin, unit);
        assert.deepStrictEqual(shown, {
          content:
            "motd=server wins\nregion=eu-west\nname=arena\nport=30080\nurl=https://play.example.com\njoin=\nliteral={{MOTD}}\n",
          containsSecret: false,
        });
        assert.deepStrictEqual(after, before, "no file, and no event moved the cursor");
        assert.deepStrictEqual(after.value, []);

        const file = yield* files.create(world.admin, unit, { target: "/srv/arena.txt", content });
        yield* (yield* UnitReconciler).start(world.admin, unit);
        yield* TestLifecycle.started(unit);
        const written = yield* TestLifecycle.onHost(`${TestLifecycle.MANAGED}/${unit}/${file.id}`);
        assert.strictEqual(shown.content, written);
      }),
    ),
  );

  it.effect("answers the same whatever a secret holds", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const { unit } = yield* arena(world);
        const variables = yield* Variables;
        // One byte of room beside the masks: a longer secret would not fit, were it counted.
        const draft = "rcon={{RCON_PASSWORD}} shared={{SHARED_KEY}}\n";
        const masked = `rcon=${SECRET_MASK} shared=${SECRET_MASK}\n`;
        const filler = "x".repeat(MAX_MANAGED_FILE_BYTES - Buffer.byteLength(masked) - 1);
        for (const value of ["hunter2", "", "two\nlines", "nul\0", "x".repeat(10_000)]) {
          yield* variables.edit(world.admin, { kind: "unit", id: unit }, [
            { op: "set", key: "RCON_PASSWORD", kind: "secret", value },
          ]);
          const shown = yield* previewAs(world.admin, unit, draft);
          assert.deepStrictEqual(shown, { content: masked, containsSecret: true });
          const full = yield* previewAs(world.admin, unit, draft + filler);
          assert.isTrue(full.content === masked + filler, "its size says nothing either");
        }
      }),
    ),
  );

  it.effect("shows a project's variables only to a person who may read the project's", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const { unit, project } = yield* arena(world);
        const { principal: serverOnly } = yield* TestAccess.join(
          world.admin,
          "vera",
          Access.unitScope(unit),
          Access.VIEWER_ROLE_ID,
        );
        const { principal: projectWide } = yield* TestAccess.join(
          world.admin,
          "paul",
          Access.projectScope(project),
          Access.VIEWER_ROLE_ID,
        );

        const own = yield* previewAs(serverOnly, unit, "{{MOTD}} {{RCON_PASSWORD}}");
        assert.deepStrictEqual(own, {
          content: `server wins ${SECRET_MASK}`,
          containsSecret: true,
        });
        for (const name of ["REGION", "SHARED_KEY", "UNKNOWN"]) {
          const refused = yield* Effect.flip(previewAs(serverOnly, unit, `{{${name}}}`));
          assert.deepInclude(refused, {
            _tag: "TemplateError",
            reason: "unknown",
            detail: `{{${name}}} is not a variable or built-in.`,
          });
        }
        const wide = yield* previewAs(projectWide, unit, "{{REGION}} {{SHARED_KEY}}");
        assert.deepStrictEqual(wide, { content: `eu-west ${SECRET_MASK}`, containsSecret: true });

        const blind = yield* TestAccess.agent(world.admin, [
          { scope: Access.unitScope(unit), permission: "console.read" },
        ]);
        const closed = yield* TestAccess.refusal(previewAs(blind, unit, "{{"));
        assert.strictEqual(closed, "Forbidden", "said before anything about the draft");
      }),
    ),
  );
});
