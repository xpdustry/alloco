import { type Ids } from "@alloco/contract";
import { envLines } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { Organisations } from "#access/Organisations.ts";
import { Projects } from "#catalog/Projects.ts";
import { Units } from "#catalog/Units.ts";
import { Variables } from "#catalog/Variables.ts";
import { Domains } from "#domains/Domains.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import * as TestStore from "#store/TestStore.ts";

import * as TestLifecycle from "./TestLifecycle.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

/** A recipe whose HTTP port is its `game-web` port. */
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
install:
  - name: Download
    shell: { script: "echo installing" }
`;

const TEMPLATE =
  "port={{ALLOCO_PORT_GAME_WEB}}\ndomain={{ALLOCO_DOMAIN}}\nurl={{ALLOCO_URL}}\nname={{ALLOCO_SERVER}}\norg={{ALLOCO_ORG}}\n";

layer(TestStore.platform, { buildPerTest: true })("units/TemplateBuiltins", (it) => {
  it.effect("fills a published port by its recipe name and the primary domain on start", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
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
        // Declared but unpublished: it fills nothing.
        yield* units.addPort(world.admin, unit.id, { containerPort: 25_565, protocol: "udp" });
        const domains = yield* Domains;
        yield* domains.claim(world.admin, unit.id, {
          portId: web.id,
          hostname: "play.example.com",
        });
        // Claimed later, so `play` stays the primary domain.
        yield* TestClock.adjust("1 millis");
        const www = yield* domains.claim(world.admin, unit.id, {
          portId: web.id,
          hostname: "www.example.com",
        });
        const revision = yield* TestLifecycle.recipeRevision(RECIPE);
        yield* TestLifecycle.desire(unit.id, revision);
        const file = yield* (yield* ManagedFiles).create(world.admin, unit.id, {
          target: "/srv/motd.txt",
          content: TEMPLATE,
        });

        yield* (yield* UnitReconciler).start(world.admin, unit.id);
        yield* TestLifecycle.started(unit.id);
        const [created] = yield* (yield* FakeEngineControl).created;
        const env = created === undefined ? [] : envLines(created.resolved.process);
        assert.includeMembers(
          [...env],
          [
            "ALLOCO_PORT_GAME_WEB=30080",
            "ALLOCO_ORG=xpdustry",
            "ALLOCO_SERVER=arena",
            "ALLOCO_PROJECT=games",
            "ALLOCO_DOMAIN=play.example.com",
            "ALLOCO_URL=https://play.example.com",
          ],
        );
        assert.isFalse(env.some((line) => line.startsWith("ALLOCO_PORT_QUERY=")));
        const rendered = yield* TestLifecycle.onHost(
          `${TestLifecycle.MANAGED}/${unit.id}/${file.id}`,
        );
        assert.strictEqual(
          rendered,
          "port=30080\ndomain=play.example.com\nurl=https://play.example.com\nname=arena\norg=xpdustry\n",
        );
        const pending = Effect.map(
          units.get(world.admin, unit.id),
          (row) => row.value.config?.pendingRestart,
        );
        const initial = yield* pending;
        assert.isFalse(initial);
        yield* domains.update(world.admin, unit.id, www.domain.id, { primary: true });
        const changed = yield* pending;
        assert.isTrue(changed);
        yield* (yield* UnitReconciler).restart(world.admin, unit.id);
        yield* TestLifecycle.started(unit.id);
        const restarted = yield* pending;
        assert.isFalse(restarted);
        const updated = yield* TestLifecycle.onHost(
          `${TestLifecycle.MANAGED}/${unit.id}/${file.id}`,
        );
        assert.include(updated, "domain=www.example.com\nurl=https://www.example.com");

        // The script can use the same published port even after the last template is gone.
        yield* (yield* ManagedFiles).delete(world.admin, unit.id, file.id, file.revision);
        yield* (yield* UnitReconciler).restart(world.admin, unit.id);
        yield* TestLifecycle.started(unit.id);
        const latest = (yield* (yield* FakeEngineControl).created).at(-1);
        assert.includeMembers(
          [...(latest === undefined ? [] : envLines(latest.resolved.process))],
          ["ALLOCO_PORT_GAME_WEB=30080", "ALLOCO_DOMAIN=www.example.com"],
        );
        const moved = yield* TestLifecycle.recipeRevision(RECIPE.replace("game-web", "public"));
        yield* TestLifecycle.desire(unit.id, moved);
        const renamed = yield* pending;
        assert.isTrue(renamed, "a renamed port changes the shell environment");
      }),
    ),
  );

  it.effect(
    "asks a restart after the organisation is renamed, unless a variable hides its name",
    () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const project = yield* (yield* Projects).create(world.admin, world.org, {
            name: "games",
          });
          const units = yield* Units;
          const reconciler = yield* UnitReconciler;
          const revision = yield* TestLifecycle.recipeRevision(RECIPE);
          const start = Effect.fn("start")(function* (name: string, own?: string) {
            const unit = yield* units.create(world.admin, project.id, {
              name,
              kind: "game",
              limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 256 },
            });
            yield* TestLifecycle.desire(unit.id, revision);
            if (own !== undefined) {
              yield* (yield* Variables).edit(world.admin, { kind: "unit", id: unit.id }, [
                { op: "set", key: "ALLOCO_ORG", kind: "value", value: own },
              ]);
            }
            yield* reconciler.start(world.admin, unit.id);
            yield* TestLifecycle.started(unit.id);
            return unit.id;
          });
          const reasons = (id: Ids.UnitId) =>
            Effect.map(
              units.get(world.admin, id),
              (row) => row.value.config?.pendingRestartReasons,
            );
          const plain = yield* start("plain");
          const hidden = yield* start("hidden", "Own name");

          const organisations = yield* Organisations;
          const org = yield* organisations.get(world.admin, world.org);
          yield* organisations.update(world.admin, world.org, {
            name: "Renamed",
            revision: org.value.revision,
          });
          const waiting = yield* reasons(plain);
          assert.deepStrictEqual(waiting, ["variables"]);
          const untouched = yield* reasons(hidden);
          assert.deepStrictEqual(untouched, []);

          yield* reconciler.restart(world.admin, plain);
          yield* TestLifecycle.started(plain);
          const latest = (yield* (yield* FakeEngineControl).created).at(-1);
          assert.include(
            latest === undefined ? [] : envLines(latest.resolved.process),
            "ALLOCO_ORG=Renamed",
          );
          const settled = yield* reasons(plain);
          assert.deepStrictEqual(settled, []);
        }),
      ),
  );

  it.effect("fills an optional variable left unset with nothing, and still refuses a typo", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const project = yield* (yield* Projects).create(world.admin, world.org, { name: "games" });
        const units = yield* Units;
        const revision = yield* TestLifecycle.recipeRevision(
          `${RECIPE}variables:\n  JOIN_PASSWORD: { secret: true }\n  OWNER: { required: true }\n  SIZE: { default: "2" }\n  TOKEN: { secret: true, generate: { length: 16 } }\n`,
        );
        /** Starts a server of the recipe whose one file says `password={{name}}`. */
        const startWith = Effect.fn("startWith")(function* (server: string, name: string) {
          const unit = yield* units.create(world.admin, project.id, {
            name: server,
            kind: "game",
            limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 256 },
          });
          yield* TestLifecycle.desire(unit.id, revision);
          const file = yield* (yield* ManagedFiles).create(world.admin, unit.id, {
            target: "/srv/config.txt",
            content: `password={{${name}}}\n`,
          });
          yield* (yield* UnitReconciler).start(world.admin, unit.id);
          return { unit: unit.id, source: `${TestLifecycle.MANAGED}/${unit.id}/${file.id}` };
        });

        const open = yield* startWith("open", "JOIN_PASSWORD");
        yield* TestLifecycle.started(open.unit);
        const rendered = yield* TestLifecycle.onHost(open.source);
        assert.strictEqual(rendered, "password=\n", "unset, it is left empty");

        // Cleared since: a value its recipe gave it does not turn into nothing.
        for (const name of ["JOIN_PASSWORT", "OWNER", "SIZE", "TOKEN"]) {
          const typo = yield* startWith(name.toLowerCase().replaceAll("_", "-"), name);
          const refused = yield* TestLifecycle.unitIs(typo.unit, (view) => view.cause !== null);
          assert.include(
            refused.cause,
            `{{${name}}} is not a variable or built-in.`,
            `${name}: a typo, or a variable meant to have a value, does not fill in empty`,
          );
        }
      }),
    ),
  );
});
