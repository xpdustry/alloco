import type { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Statement } from "effect/sql";
import * as Tracer from "effect/Tracer";

import { Organisations } from "#access/Organisations.ts";
import { Projects } from "#catalog/Projects.ts";
import { selectUnits } from "#catalog/UnitRows.ts";
import { Units } from "#catalog/Units.ts";
import { Variables } from "#catalog/Variables.ts";
import { Domains } from "#domains/Domains.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import { Volumes } from "#storage/Volumes.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as TestStore from "#store/TestStore.ts";

import * as TestLifecycle from "./TestLifecycle.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

const recipe = (port: string) =>
  TestLifecycle.GRACEFUL_RECIPE.concat(
    `ports:\n  - { name: ${port}, containerPort: 8080, protocol: tcp }\n`,
  );

const STATEMENT = "statement";

/** The answer of `effect` and how many statements SQLite ran for it. */
const counted = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  let statements = 0;
  const tracer = Tracer.make({
    span: (options) => {
      if (options.name === STATEMENT) statements += 1;
      return new Tracer.NativeSpan(options);
    },
  });
  const answer = yield* effect.pipe(
    Effect.provideService(Statement.SpanNameGenerator, () => STATEMENT),
    Effect.withTracer(tracer),
  );
  return { answer, statements };
});

layer(TestStore.platform, { buildPerTest: true })("units/PendingRestarts", (it) => {
  it.effect("lists what each server waits to restart for, in as many queries as for one", () =>
    TestLifecycle.world(({ admin, org }) =>
      Effect.gen(function* () {
        const project = yield* (yield* Projects).create(admin, org, { name: "games" });
        yield* (yield* Organisations).addPortRange(admin, org, {
          fromPort: 30_000,
          toPort: 30_100,
        });
        const units = yield* Units;
        const [variables, files, domains] = [yield* Variables, yield* ManagedFiles, yield* Domains];
        const start = Effect.fn("start")(function* (name: string, index: number) {
          const unit = yield* units.create(admin, project.id, { name, kind: "game" });
          const port = yield* units.addPort(admin, unit.id, {
            containerPort: 8080,
            protocol: "tcp",
            http: true,
            hostPort: 30_000 + index,
          });
          const revision = yield* TestLifecycle.recipeRevision(recipe(`web-${name}`));
          yield* TestLifecycle.desire(unit.id, revision);
          const volume = yield* (yield* Volumes).create(admin, project.id, {
            name,
            capBytes: 1024 * 1024 * 1024,
          });
          yield* TestLifecycle.mount(unit.id, volume.id, "/data");
          yield* variables.edit(admin, { kind: "unit", id: unit.id }, [
            { op: "set", key: "MOTD", kind: "value", value: name },
          ]);
          const motd = yield* files.create(admin, unit.id, {
            target: "/data/motd.txt",
            content: `${name} {{ALLOCO_SERVER}} {{MOTD}}`,
          });
          yield* domains.claim(admin, unit.id, {
            portId: port.id,
            hostname: `${name}.example.com`,
          });
          yield* (yield* UnitReconciler).start(admin, unit.id);
          yield* TestLifecycle.started(unit.id);
          return { id: unit.id, motd, revision };
        });
        const file = yield* start("file", 0);
        const image = yield* start("image", 1);
        const same = yield* start("same", 2);
        const variable = yield* start("variable", 3);
        const readDb = yield* ReadDb;
        const waiting = Effect.fnUntraced(function* (ids: ReadonlyArray<Ids.UnitId>) {
          const select = ReadSql.use((sql) => selectUnits(sql.in("u.id", ids)));
          const { answer, statements } = yield* counted(readDb.read(select));
          const reasons = answer.map(({ unit }) => [unit.name, unit.config.pendingRestartReasons]);
          return { reasons, statements };
        });
        const ids = [file.id, image.id, same.id, variable.id];
        const fresh = yield* waiting(ids);
        assert.deepStrictEqual(fresh.reasons, [
          ["file", []],
          ["image", []],
          ["same", []],
          ["variable", []],
        ]);

        yield* files.update(admin, file.id, file.motd.id, {
          content: "changed",
          revision: file.motd.revision,
        });
        const spec = { ...TestLifecycle.SPEC, image: "registry.example/paper:1.22" };
        yield* TestLifecycle.desireSpec(image.id, spec, image.revision);
        yield* variables.edit(admin, { kind: "unit", id: variable.id }, [
          { op: "set", key: "EXTRA", kind: "value", value: "1" },
        ]);
        const together = yield* waiting(ids);
        assert.deepStrictEqual(together.reasons, [
          ["file", ["files"]],
          ["image", ["image"]],
          ["same", []],
          ["variable", ["variables"]],
        ]);
        const alone = yield* waiting([file.id]);
        assert.isAbove(alone.statements, 0);
        assert.strictEqual(together.statements, alone.statements);
      }),
    ),
  );
});
