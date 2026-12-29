/**
 * `alloco update` and `alloco recover` end to end: the real root, real data directories, and the
 * updater's containers and loopback node scripted, as the updater container would run them.
 */

import * as CliExit from "@alloco/cli/CliErrors.ts";
import * as Settings from "@alloco/cli/CliSettings.ts";
import * as Commands from "@alloco/cli/Commands.ts";
import { FileMode } from "@alloco/contract";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { FakeSelfContainersControl } from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as HostLayer from "@alloco/runtime/host/Host.ts";
import * as Cli from "@alloco/server/app/Cli.ts";
import { nodeCommand } from "@alloco/server/system/cli/NodeCommand.ts";
import { updateCommand } from "@alloco/server/system/cli/UpdateCommand.ts";
import * as SelfUpdate from "@alloco/server/system/SelfUpdate.ts";
import * as TestRecovery from "@alloco/server/system/TestRecovery.ts";
import * as TestUpdater from "@alloco/server/system/TestUpdater.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { ran } from "#TestOffline.ts";

/** One `alloco` run, with no environment but what `argv` says. */
const alloco = (argv: ReadonlyArray<string>, stdin?: string) => ran(Cli.run(argv), stdin);

const expect = Effect.fn("expect")(function* (
  code: number,
  argv: ReadonlyArray<string>,
  stdin?: string,
) {
  const result = yield* alloco(argv, stdin);
  assert.strictEqual(
    result.code,
    code,
    `alloco ${Arr.join(argv, " ")}\n${result.out}\n${result.err}`,
  );
  return result;
});

describe("alloco recover", () => {
  it.effect("restore-db restores a backup by id and refuses one whose checksum is off", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir, backupId } = yield* TestRecovery.seeded;
      const restoring = (volumesDir: string) => [
        "recover",
        "restore-db",
        "--data-dir",
        dataDir,
        "--backups-dir",
        backupsDir,
        "--volumes-dir",
        volumesDir,
        "--backup",
        backupId,
      ];
      const argv = restoring(dataDir);
      const checking = ["recover", "doctor", "--data-dir", dataDir, "--backups-dir", backupsDir];
      const healthy = yield* expect(0, checking);
      assert.include(healthy.out, backupId);
      const absent = checking.with(3, `${dataDir}/absent`);
      yield* expect(1, absent);
      const listed = yield* expect(2, argv.slice(0, -2));
      assert.include(listed.out, backupId);
      const done = yield* expect(0, argv);
      assert.match(done.out, /^previous\s+\S/mu);
      assert.include(done.out, "including any revoked since");
      assert.include(done.out, "--revoke-credentials");
      const revoked = yield* expect(0, [...argv, "--revoke-credentials"]);
      assert.match(revoked.out, /^revoked\s+2 session\(s\), 1 API token\(s\), 1 invite\(s\)$/mu);
      assert.notInclude(revoked.out, "including any revoked since");
      for (const out of [done.out, revoked.out]) {
        assert.include(out, "whatever --revoke-credentials did: its password of then");
        assert.include(out, "reset-password` every account whose password changed since");
      }
      const unmounted = yield* expect(1, restoring(`${dataDir}/unmounted`));
      assert.include(unmounted.err, "mount the volumes directory");
      yield* fs.writeFile(`${backupsDir}/${backupId}.db`, new TextEncoder().encode("x"), {
        flag: "a",
      });
      const refused = yield* expect(1, argv);
      assert.include(refused.err, "its manifest records");
    }).pipe(Effect.scoped, Effect.provide([HostLayer.layer(), BunServices.layer])),
  );
});

describe("alloco update", () => {
  /** `alloco update` over the scripted world: its containers, loopback node and data directory. */
  const scriptedIn = Effect.fn("scriptedIn")(function* (env?: Readonly<Record<string, string>>) {
    const host = yield* Host;
    const containers = yield* SelfContainers;
    const logger = yield* Logger;
    const platform = Context.make(Host, host).pipe(
      Context.add(SelfContainers, containers),
      Context.add(Logger, logger),
    );
    const http = yield* HttpClient.HttpClient;
    const root = Commands.root([
      updateCommand(Settings.Json, () => Layer.succeedContext(platform)),
      nodeCommand(Settings.Json, () => Layer.succeedContext(platform)),
    ]);
    const drive = yield* TestUpdater.driver;
    return (argv: ReadonlyArray<string>) =>
      ran(
        drive(
          CliExit.run(root, argv).pipe(Effect.provideService(HttpClient.HttpClient, http)),
        ).pipe(Effect.flatten),
        undefined,
        env,
      );
  });
  const scripted = scriptedIn();
  const insideNode = scriptedIn({ ALLOCO_NODE_CONTAINER: "alloco" });

  it.effect("runs an update to done, then reports it; a rolled back one exits 1", () =>
    Effect.gen(function* () {
      const world = yield* TestUpdater.UpdateWorld;
      const update = yield* scripted;
      const { dataDir } = world;
      const none = yield* expect(0, ["update", "status", "--data-dir", dataDir, "--json"]);
      assert.strictEqual(none.out, "null");
      world.script.newNode = "down";
      const failed = yield* update([
        "node",
        "restart",
        "--data-dir",
        dataDir,
        "--update-id",
        "u2",
        "--deadline-seconds",
        "5",
      ]);
      assert.strictEqual(failed.code, 1);
      assert.include(failed.err, "update u2 rolled back");
      world.script.newNode = "ready";
      const done = yield* update(["node", "restart", "--data-dir", dataDir, "--update-id", "u1"]);
      assert.strictEqual(done.code, 0, done.err);
      assert.match(done.out, /^stage\s+done$/mu);
      const status = yield* expect(0, ["update", "status", "--data-dir", dataDir, "--json"]);
      assert.include(status.out, '"stage": "done"');
    }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );

  it.effect(
    "refuses to run inside the running node's own container, before touching anything",
    () =>
      Effect.gen(function* () {
        const world = yield* TestUpdater.UpdateWorld;
        const update = yield* insideNode;
        const refused = yield* update(["node", "restart", "--data-dir", world.dataDir]);
        assert.strictEqual(refused.code, 1, refused.err);
        assert.include(refused.err, "`alloco node restart` would stop the container it runs in");
        const status = yield* expect(0, [
          "update",
          "status",
          "--data-dir",
          world.dataDir,
          "--json",
        ]);
        assert.strictEqual(status.out, "null");
      }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );
});

describe("alloco update node", () => {
  it.effect("asks the node when it is not told to work on this host", () =>
    Effect.gen(function* () {
      const env = { HOME: "/nonexistent", ALLOCO_URL: "http://127.0.0.1:9" };
      const anywhere = yield* ran(Cli.run(["update", "node"]), undefined, env);
      assert.include(anywhere.err, "http://127.0.0.1:9");
      const mixed = yield* expect(2, ["update", "node", "--deadline-seconds", "5"]);
      assert.include(mixed.err, "go with --manifest");
      const nowhere = yield* expect(2, ["update", "node", "--manifest", "/m.json"]);
      assert.include(nowhere.err, "pass the node's --data-dir");
    }),
  );
});

describe("alloco update self", () => {
  it.effect("leaves a binary alone that install.sh --cli did not put there", () =>
    Effect.gen(function* () {
      const refused = yield* expect(1, ["update", "self"]);
      assert.include(refused.err, "was not installed by `install.sh --cli`");
    }),
  );

  it.effect("runs the whole installer of the latest release, or none of it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-update-self-" });
      yield* fs.makeDirectory(`${home}/.local/bin`, { recursive: true });
      yield* fs.symlink(process.execPath, `${home}/.local/bin/alloco`);
      // A curl that keeps what it was asked and answers with `script`, then exits `code`.
      const updating = Effect.fnUntraced(function* (script: string, code: number) {
        yield* fs.writeFileString(`${home}/script`, script);
        yield* fs.writeFileString(
          `${home}/curl`,
          `#!/bin/sh\necho "$@" >${home}/asked\ncat ${home}/script\nexit ${code}\n`,
          { mode: FileMode.of({ owner: { r: true, x: true, w: true } }) },
        );
        const stubbed = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) return Effect.die("one command at a time");
          return spawner.spawn(
            ChildProcess.make(command.command, command.args, {
              ...command.options,
              extendEnv: true,
              // HOME too: an installer that got past the stub must not reach the real one.
              // oxlint-disable-next-line effecttsgo/process-env -- our curl first, then the host's shell tools.
              env: { HOME: home, PATH: `${home}:${process.env["PATH"]}` },
            }),
          );
        });
        return yield* ran(
          Cli.run(["update", "self"]).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, stubbed),
          ),
          undefined,
          { HOME: home },
        );
      });
      const installer = `echo "$@" >${home}/installed\n`;
      const updated = yield* updating(installer, 0);
      assert.strictEqual(updated.code, 0, updated.err);
      const given = yield* fs.readFileString(`${home}/installed`);
      assert.strictEqual(given, "--cli\n");
      const asked = yield* fs.readFileString(`${home}/asked`);
      assert.match(asked, /^-fsSL --proto =https https:\/\/github\.com\/xpdustry\/alloco\//u);

      yield* fs.remove(`${home}/installed`);
      for (const [script, code] of [
        [installer, 22],
        ["exit 1", 0],
      ] as const) {
        const failed = yield* updating(script, code);
        assert.strictEqual(failed.code, 1);
        assert.include(failed.err, "The CLI was not updated, and still works");
        const installed = yield* fs.exists(`${home}/installed`);
        assert.isFalse(installed, "a download cut short runs nothing");
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});

describe("alloco node", () => {
  it.effect("stops and starts the node by hand, and never makes a one-time updater restart", () =>
    Effect.gen(function* () {
      const control = yield* FakeSelfContainersControl;
      const host = yield* Host;
      const containers = yield* SelfContainers;
      const logger = yield* Logger;
      const platform = Context.make(Host, host).pipe(
        Context.add(SelfContainers, containers),
        Context.add(Logger, logger),
      );
      const node = (...argv: ReadonlyArray<string>) =>
        ran(
          Cli.run(["node", ...argv], () => Layer.succeedContext(platform)),
          undefined,
        );
      const stopped = yield* node("stop");
      assert.strictEqual(stopped.code, 0, stopped.err);
      assert.isFalse(control.byName("alloco")?.running);
      const started = yield* node("start");
      assert.strictEqual(started.code, 0, started.err);
      assert.deepInclude(control.byName("alloco"), { running: true, restartPolicy: "always" });
      control.seed({
        id: "updater",
        name: SelfUpdate.UPDATER_NAME,
        image: TestUpdater.OLD_IMAGE,
        running: false,
        restartPolicy: "no",
        labels: { [SelfUpdate.UPDATER_LABEL]: "u1" },
        env: {},
      });
      const refused = yield* node("start", SelfUpdate.UPDATER_NAME);
      assert.strictEqual(refused.code, 1);
      assert.include(refused.err, "alloco update status");
      assert.deepInclude(control.byName(SelfUpdate.UPDATER_NAME), {
        running: false,
        restartPolicy: "no",
      });
    }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );
});
