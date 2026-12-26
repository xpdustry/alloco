/**
 * `alloco update` and `alloco recover` end to end: the real root, real data directories, and the
 * updater's containers and loopback node scripted, as the updater container would run them.
 */
import * as NodeHttp from "node:http";

import * as CliExit from "@alloco/cli/CliErrors.ts";
import * as Settings from "@alloco/cli/CliSettings.ts";
import * as Commands from "@alloco/cli/Commands.ts";
import { FileMode } from "@alloco/contract";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { FakeSelfContainersControl } from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as HostLayer from "@alloco/runtime/host/Host.ts";
import { HostFsError } from "@alloco/runtime/host/HostErrors.ts";
import * as Cli from "@alloco/server/app/Cli.ts";
import * as TestS3 from "@alloco/server/backups/store/TestS3.ts";
import { updateCommand } from "@alloco/server/system/cli/UpdateCommand.ts";
import * as SelfUpdate from "@alloco/server/system/SelfUpdate.ts";
import * as TestRecovery from "@alloco/server/system/TestRecovery.ts";
import * as TestUpdater from "@alloco/server/system/TestUpdater.ts";
import * as UpdateRecord from "@alloco/server/system/UpdateRecord.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { ran } from "#TestOffline.ts";

const decodeReport = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      problems: Schema.Array(Schema.String),
      backups: Schema.Array(Schema.Struct({ id: Schema.String })),
    }),
  ),
);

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

const holdingLock = (dataDir: string) =>
  Effect.flatMap(Host, (host) => host.acquireStoreLock(`${dataDir}/store.lock`));

describe("alloco recover fetch-db", () => {
  it.effect("brings back a node whose disk is gone from the bucket and the saved key alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir, backupId, backupSha256 } = yield* TestRecovery.seeded;
      const stub = yield* TestS3.stubServer;
      for (const name of [`${backupId}.db`, `${backupId}.json`]) {
        const bytes = yield* fs.readFile(`${backupsDir}/${name}`);
        stub.objects.set(`nodes/ins_1/${name}`, bytes);
      }
      const lost = yield* fs.makeTempDirectoryScoped();
      const secret = Redacted.value(TestS3.CREDENTIALS.secretAccessKey);
      const bucket = [
        `--endpoint=${stub.endpoint}`,
        "--region=us-east-1",
        "--bucket=backups",
        "--prefix=nodes",
        `--access-key-id=${TestS3.CREDENTIALS.accessKeyId}`,
      ];
      const fetchDb = ["recover", "fetch-db", "--backups-dir", `${lost}/system`, ...bucket];

      const listed = yield* expect(0, [...fetchDb, "--list"], secret);
      assert.include(listed.out, backupId);
      const written = yield* fs.exists(`${lost}/system`);
      assert.isFalse(written);

      const fetched = yield* expect(0, fetchDb, `${secret}\n`);
      assert.include(fetched.out, `${backupSha256} (matches)`);
      assert.include(fetched.out, `restore-db --backups-dir ${lost}/system --backup ${backupId}`);
      assert.notInclude(fetched.out, secret);

      yield* fs.makeDirectory(`${lost}/data`);
      yield* fs.makeDirectory(`${lost}/volumes`);
      yield* fs.copyFile(`${dataDir}/master.key`, `${lost}/data/master.key`);
      yield* fs.chmod(`${lost}/data/master.key`, FileMode.of({ owner: { r: true, w: true } }));
      const restored = yield* expect(0, [
        "recover",
        "restore-db",
        `--data-dir=${lost}/data`,
        `--backup=${backupId}`,
        `--backups-dir=${lost}/system`,
        `--volumes-dir=${lost}/volumes`,
      ]);
      assert.include(restored.out, backupSha256);

      const denied = yield* expect(1, fetchDb, "wrong");
      assert.include(denied.err, "403");
      yield* expect(2, fetchDb.with(fetchDb.indexOf("--prefix=nodes"), "--prefix=../up"), secret);
    }).pipe(Effect.scoped, Effect.provide([HostLayer.layer(), BunServices.layer])),
  );
});

describe("alloco recover", () => {
  it.effect("doctor reports a sound directory as JSON, and exits 1 once something is wrong", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir, backupId } = yield* TestRecovery.seeded;
      const base = ["recover", "doctor", "--data-dir", dataDir, "--backups-dir", backupsDir];
      const healthy = yield* expect(0, [...base, "--json"]);
      const report = yield* decodeReport(healthy.out);
      assert.deepStrictEqual(report.problems, []);
      assert.deepStrictEqual(
        report.backups.map((backup) => backup.id),
        [backupId],
      );
      yield* fs.remove(`${dataDir}/master.key`);
      const broken = yield* expect(1, base);
      assert.include(broken.out, "! master.key is missing");
      assert.include(broken.out, "  fix: restore the original master.key");
      assert.include(broken.err, "problem(s)");
    }).pipe(Effect.scoped, Effect.provide([HostLayer.layer(), BunServices.layer])),
  );

  it.effect("reset-password reads the password from stdin, and refuses beside a running node", () =>
    Effect.gen(function* () {
      const { dataDir } = yield* TestRecovery.seeded;
      const argv = ["recover", "reset-password", "--data-dir", dataDir, "--username", "ada"];
      const held = yield* Effect.scoped(
        Effect.andThen(holdingLock(dataDir), alloco(argv, "s3cret\n")),
      );
      assert.strictEqual(held.code, 1);
      assert.include(held.err, "Stop it first");
      yield* TestRecovery.yields(TestRecovery.sessionsOpen(dataDir), 2);
      yield* expect(2, argv, "\n");
      const done = yield* expect(0, [...argv, "--json"], "s3cret\n");
      assert.include(done.out, '"sessionsRevoked": 2');
      yield* TestRecovery.yields(TestRecovery.sessionsOpen(dataDir), 0);
    }).pipe(Effect.scoped, Effect.provide([HostLayer.layer(), BunServices.layer])),
  );

  it.effect.each(["store.lock", "updater.lock"])(
    "node clear starts no engine while %s is held",
    (lock) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* Host;
        const dataDir = yield* fs.makeTempDirectoryScoped();
        const engine = `${dataDir}/engine`;
        yield* host.acquireStoreLock(`${dataDir}/${lock}`);
        const argv = ["node", "clear", "--data-dir", dataDir, "--installation", "ins_1"];
        const { code, err } = yield* ran(
          Cli.run([...argv, "--socket", `${dataDir}/containerd.sock`]),
          undefined,
          { ALLOCO_ENGINE_DIR: engine, ALLOCO_STATE_DIR: engine },
        );
        assert.strictEqual(code, 1);
        assert.include(err, `using ${dataDir}/${lock}`);
        const started = yield* fs.exists(engine);
        assert.isFalse(started);
      }).pipe(Effect.scoped, Effect.provide([HostLayer.layer(), BunServices.layer])),
  );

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
      const done = yield* expect(0, argv);
      assert.match(done.out, /^previous\s+\S/mu);
      assert.include(done.out, "including any revoked since");
      assert.include(done.out, "--revoke-credentials");
      const revoked = yield* expect(0, [...argv, "--revoke-credentials"]);
      assert.match(revoked.out, /^revoked\s+2 session\(s\), 0 API token\(s\), 0 invite\(s\)$/mu);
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

describe("alloco exit codes", () => {
  it.effect("exits 2 for bad usage, 1 for a failure, 0 when done", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dataDir = yield* fs.makeTempDirectoryScoped();
      const partial = yield* alloco([
        "update",
        "run",
        "--data-dir",
        dataDir,
        "--target-image",
        "x",
      ]);
      assert.strictEqual(partial.code, 2);
      assert.include(partial.err, "must be set together");
      const unknown = yield* alloco(["update", "status", "--data-dir", dataDir, "--nope"]);
      assert.strictEqual(unknown.code, 2);
      // Removing its own container would SIGKILL the updater before it exits: no such flag.
      const removing = yield* alloco([
        "update",
        "run",
        "--data-dir",
        dataDir,
        "--remove-self",
        "alloco-updater",
      ]);
      assert.strictEqual(removing.code, 2);
      const doctor = yield* alloco([
        "recover",
        "doctor",
        "--data-dir",
        dataDir,
        "--backups-dir",
        dataDir,
      ]);
      assert.strictEqual(doctor.code, 1);
      assert.include(doctor.err, "error: 1 problem(s)");
      const status = yield* alloco(["update", "status", "--data-dir", dataDir, "--json"]);
      assert.strictEqual(status.code, 0);
      assert.strictEqual(status.out, "null");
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
      const target = [
        "--target-image",
        TestUpdater.TARGET.image,
        "--target-version",
        TestUpdater.TARGET.version,
        "--target-digest",
        TestUpdater.TARGET.digest,
      ];
      const bad = yield* update(["update", "run", "--data-dir", dataDir, "--target-image", "x"]);
      assert.strictEqual(bad.code, 2);
      world.script.newNode = "down";
      const failed = yield* update([
        "update",
        "run",
        "--data-dir",
        dataDir,
        "--update-id",
        "u2",
        "--deadline-seconds",
        "5",
        ...target,
      ]);
      assert.strictEqual(failed.code, 1);
      assert.include(failed.err, "update u2 rolled back");
      world.script.newNode = "ready";
      const done = yield* update([
        "update",
        "run",
        "--data-dir",
        dataDir,
        "--update-id",
        "u1",
        ...target,
      ]);
      assert.strictEqual(done.code, 0, done.err);
      assert.match(done.out, /^stage\s+done$/mu);
      const status = yield* expect(0, ["update", "status", "--data-dir", dataDir, "--json"]);
      assert.include(status.out, '"stage": "done"');
    }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );

  /** Runs an update that dies once its pre-update copies are durable. */
  const interrupted = Effect.gen(function* () {
    const world = yield* TestUpdater.UpdateWorld;
    world.script.dieAfterRecording = (record) => record.backup !== null;
    yield* TestUpdater.crashes(TestUpdater.runOnce());
    world.script.dieAfterRecording = undefined;
    return yield* TestUpdater.recordedAt("running");
  });

  it.effect("resumes an interrupted update to done, and finds nothing left to resume after", () =>
    Effect.gen(function* () {
      const { dataDir } = yield* TestUpdater.UpdateWorld;
      const update = yield* scripted;
      const resume = ["update", "resume", "--data-dir", dataDir];
      const none = yield* update(resume);
      assert.strictEqual(none.code, 1);
      assert.include(none.err, "Nothing to resume");
      yield* interrupted;
      const unknown = yield* update([...resume, "--target-image", "x"]);
      assert.strictEqual(unknown.code, 2, "resume takes no target");
      const done = yield* update(resume);
      assert.strictEqual(done.code, 0, done.err);
      assert.include(done.err, "its database from before the update");
      assert.match(done.out, /^stage\s+done$/mu);
      yield* TestUpdater.swapped;
      const again = yield* update(resume);
      assert.strictEqual(again.code, 0, again.err);
      assert.include(again.err, "already finished: nothing to resume");
      // As left by an updater that ended before it removed its copy: the node takes no changes.
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(`${dataDir}/update.alloco.db`, "");
      const held = yield* expect(0, ["update", "status", "--data-dir", dataDir]);
      assert.include(held.out, "alloco update resume");
      const last = yield* update(resume);
      assert.strictEqual(last.code, 0, last.err);
      assert.include(last.err, "finishing update");
      yield* TestUpdater.swapped;
    }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );

  it.effect("says to reboot when a disk turned read-only refuses a resume", () =>
    Effect.gen(function* () {
      const { dataDir } = yield* TestUpdater.UpdateWorld;
      const host = yield* Host;
      yield* interrupted;
      const readOnly = Host.of({
        ...host,
        acquireStoreLock: (path) =>
          HostFsError.make({ operation: "open", path, detail: "EROFS: read-only file system" }),
      });
      const update = yield* scripted.pipe(Effect.provideService(Host, readOnly));
      const refused = yield* update(["update", "resume", "--data-dir", dataDir]);
      assert.strictEqual(refused.code, 1);
      assert.include(refused.err, "EROFS");
      assert.include(refused.err, UpdateRecord.DISK_ADVICE);
    }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );

  it.effect("exits 1 when resuming ends on the previous version", () =>
    Effect.gen(function* () {
      const world = yield* TestUpdater.UpdateWorld;
      const update = yield* scripted;
      yield* interrupted;
      world.script.newNode = "down";
      const argv = ["update", "resume", "--data-dir", world.dataDir, "--deadline-seconds", "5"];
      const back = yield* update(argv);
      assert.strictEqual(back.code, 1);
      assert.include(back.err, "rolled back");
      const record = yield* TestUpdater.recordedAt("rolled_back");
      yield* TestUpdater.restored(record);
    }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );

  it.effect(
    "prints the whole command that resumes an update, from status and inside the node",
    () =>
      Effect.gen(function* () {
        const { dataDir } = yield* TestUpdater.UpdateWorld;
        const left = yield* interrupted;
        const command = "alloco update resume";
        const status = yield* expect(0, ["update", "status", "--data-dir", dataDir]);
        assert.include(status.out, command);
        const inside = yield* insideNode;
        const refused = yield* inside(["update", "resume", "--data-dir", dataDir]);
        assert.strictEqual(refused.code, 1);
        assert.include(refused.err, command);
        const kept = yield* TestUpdater.recordedAt("running");
        assert.deepStrictEqual(kept, left);
      }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );

  it.effect("resumes when the updater container the node started is started again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir } = yield* TestUpdater.UpdateWorld;
      const update = yield* scripted;
      const left = yield* interrupted;
      const manifest = `${dataDir}/${SelfUpdate.MANIFEST_FILE}`;
      yield* fs.writeFileString(
        manifest,
        `{"version": "${left.to.version}", "images": {"alloco": "${left.to.image}"}}`,
      );
      const argv = ["update", "run", "--manifest", manifest, "--data-dir", dataDir];
      const done = yield* update([...argv, "--update-id", left.updateId]);
      assert.strictEqual(done.code, 0, done.err);
      yield* TestUpdater.swapped;
    }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );

  it.effect("runs the command the node starts its updater container with, to done", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const world = yield* TestUpdater.UpdateWorld;
      // The container's PID 1 is the image's `alloco`, which runs the CLI as `scripted` does.
      const update = yield* scripted;
      const spec = SelfUpdate.updaterSpec(
        {
          name: "alloco",
          env: {
            ALLOCO_DATA_DIR: world.dataDir,
            ALLOCO_CONTAINERD_SOCKET: "/run/containerd/containerd.sock",
          },
          mounts: [],
          logDir: "/srv/alloco/logs/node",
        },
        TestUpdater.IMAGE_ID,
        "u-sibling",
      );
      if (typeof spec === "string") return yield* Effect.die(spec);
      assert.strictEqual(spec.cmd?.[0], "alloco");
      yield* fs.writeFileString(
        `${world.dataDir}/${SelfUpdate.MANIFEST_FILE}`,
        `{"version": "${TestUpdater.TARGET.version}", "images": {"alloco": "${TestUpdater.TARGET.image}"}}`,
      );
      const done = yield* update(spec.cmd?.slice(1) ?? []);
      assert.strictEqual(done.code, 0, done.err);
      assert.match(done.out, /^update\s+u-sibling$/mu);
      assert.match(done.out, /^stage\s+done$/mu);
    }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );

  it.effect(
    "refuses to run inside the running node's own container, before touching anything",
    () =>
      Effect.gen(function* () {
        const world = yield* TestUpdater.UpdateWorld;
        const update = yield* insideNode;
        const target = [
          "--target-image",
          TestUpdater.TARGET.image,
          "--target-version",
          TestUpdater.TARGET.version,
          "--target-digest",
          TestUpdater.TARGET.digest,
        ];
        for (const argv of [target, []]) {
          const refused = yield* update(["update", "run", "--data-dir", world.dataDir, ...argv]);
          assert.strictEqual(refused.code, 1, refused.err);
          assert.include(refused.err, "`alloco update run` would stop the container it runs in");
          assert.include(refused.err, "alloco update run");
        }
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

  it.effect("takes its target from a manifest, never beside the --target-* flags", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const world = yield* TestUpdater.UpdateWorld;
      const update = yield* scripted;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-manifest-" });
      const manifest = Effect.fn("manifest")(function* (name: string, content: string) {
        yield* fs.writeFileString(`${dir}/${name}.json`, content);
        return `${dir}/${name}.json`;
      });
      const shipped = (images: string) =>
        `{"version": "${TestUpdater.TARGET.version}", "images": ${images}}`;
      const base = ["update", "run", "--data-dir", world.dataDir, "--manifest"];

      const refusals = [
        [shipped('{"alloco": "registry.example/alloco:0.1.0"}'), "not pinned by digest"],
        [
          shipped(`{"alloco": "${TestUpdater.TARGET.image}", "gateway": "caddy:2"}`),
          "names gateway image caddy:2, which is not pinned by digest",
        ],
        [
          shipped(
            `{"alloco": "${TestUpdater.TARGET.image}", "builder": "moby/buildkit:v0.26.3-rootless"}`,
          ),
          "names builder image moby/buildkit:v0.26.3-rootless, which is not pinned by digest",
        ],
        [shipped('"registry.example/alloco:0.1.0"'), "is not a release manifest"],
        ['{"images": {"alloco": "x@sha256:new"}}', "is not a release manifest"],
        ["{not json", "is not a release manifest"],
      ] as const;
      for (const [index, [content, refusal]] of refusals.entries()) {
        const bad = yield* update([...base, yield* manifest(`bad-${index}`, content)]);
        assert.strictEqual(bad.code, 2, `${content}: ${bad.err}`);
        assert.include(bad.err, refusal, content);
      }
      const missing = yield* update([...base, `${dir}/missing.json`]);
      assert.strictEqual(missing.code, 2);
      assert.include(missing.err, "is not a release manifest: cannot read it");

      const builder = `moby/buildkit@sha256:${"b".repeat(64)}`;
      const good = yield* manifest(
        "manifest",
        shipped(
          `{"alloco": "${TestUpdater.TARGET.image}", "gateway": null, "builder": "${builder}"}`,
        ),
      );
      const both = yield* update([
        ...base,
        good,
        "--target-image",
        TestUpdater.TARGET.image,
        "--target-version",
        TestUpdater.TARGET.version,
        "--target-digest",
        TestUpdater.TARGET.digest,
      ]);
      assert.strictEqual(both.code, 2);
      assert.include(both.err, "not both");
      const legacy = yield* update([
        "update",
        "run",
        "--data-dir",
        world.dataDir,
        "--release",
        good,
      ]);
      assert.strictEqual(legacy.code, 2);
      const none = yield* expect(0, ["update", "status", "--data-dir", world.dataDir, "--json"]);
      assert.strictEqual(none.out, "null");

      // The candidate gets the release's builder; one the engine lacks is pulled first.
      const engine = yield* FakeSelfContainersControl;
      engine.addRemote(builder, { id: TestUpdater.imageId("b"), repoDigests: [] });
      const done = yield* update([...base, good, "--json"]);
      assert.strictEqual(done.code, 0, done.err);
      assert.include(engine.calls(), `pull:${builder}`);
      const launch = yield* fs.readFileString(`${world.dataDir}/launch.json`);
      assert.include(launch, builder);
      const status = yield* expect(0, ["update", "status", "--data-dir", world.dataDir, "--json"]);
      assert.include(status.out, '"stage": "done"');
      assert.include(status.out, `"digest": "${TestUpdater.TARGET.digest}"`);
    }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );

  it.effect("probes loopback nodes on browser-restricted ports such as 4190", () =>
    Effect.gen(function* () {
      const fetchBlockedPorts = [4190, 6000, 6665, 6666, 6667, 6668, 6669, 6697, 10080];
      const bindFirst = Effect.gen(function* () {
        for (const port of fetchBlockedPorts) {
          const opened = yield* Effect.callback<NodeHttp.Server | undefined>((resume) => {
            const server = NodeHttp.createServer((_request, response) => {
              response.writeHead(200, { "content-type": "application/json" });
              response.end('{"version":"0.1.0"}');
            });
            server.once("error", () => resume(Effect.undefined));
            server.listen(port, "127.0.0.1", () => resume(Effect.succeed(server)));
          });
          if (opened !== undefined) return { server: opened, port };
        }
        return undefined;
      });
      const bound = yield* Effect.acquireRelease(bindFirst, (entry) =>
        entry === undefined
          ? Effect.void
          : Effect.callback<void>((resume) => {
              entry.server.closeAllConnections();
              entry.server.close(() => resume(Effect.void));
            }),
      );
      if (bound === undefined) {
        return assert.fail("at least one browser-restricted loopback port is free");
      }
      const url = `http://127.0.0.1:${bound.port}/v1/live`;
      const nodeResponse = yield* Effect.flatMap(HttpClient.HttpClient, (c) => c.get(url)).pipe(
        Effect.provide(Client.layer),
      );
      assert.strictEqual(nodeResponse.status, 200);
    }).pipe(Effect.scoped),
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
