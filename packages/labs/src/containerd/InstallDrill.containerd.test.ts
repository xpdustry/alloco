import { Ownership } from "@alloco/contract";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { ADMIN } from "@alloco/server/access/TestAccess.ts";
import { managedDirOf } from "@alloco/server/system/NodeEngine.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Str from "effect/String";

import * as Installed from "./Installed.ts";
import { Installation, NAME, PORT, PROJECT } from "./Installed.ts";
import * as Lab from "./Lab.ts";

const MANY_FILES =
  "cd /data; for d in $(seq 1 60); do mkdir $d; head -c 2048000 /dev/urandom | split -b 2048 -a 4 - $d/f; done";

const platform = Layer.mergeAll(BunServices.layer, FetchHttpClient.layer);

layer(Layer.provideMerge(Installed.layer, platform), { excludeTestServices: true })(
  "Lab: the operator's install",
  (it) => {
    it.effect("installs from a digest-pinned manifest, and doctor finds nothing wrong", () =>
      Effect.gen(function* () {
        const node = yield* Installation;
        assert.include(node.words, `alloco runs as container ${NAME} on 127.0.0.1:${PORT}`);
        assert.include(node.words, "alloco recover doctor");
        const running = yield* Installed.nodeRuns;
        assert.isTrue(running);
        // containerd reads managed files through this mount of the host's, made from the container.
        const managed = managedDirOf(node.layout.stateDir);
        const options = yield* Lab.host("findmnt", ["-no", "OPTIONS", "-T", managed]);
        assert.notInclude(options, "noexec");
        const container = yield* Installed.nodeContainer;
        const { Labels, Spec } = yield* Lab.inspect(container);
        assert.strictEqual(Labels["containerd.io/restart.policy"], "always");
        const { layout } = node;
        assert.sameDeepMembers(
          Arr.map(
            Arr.filter(Spec.mounts, ({ source }) => source?.startsWith(node.root) === true),
            ({ source, destination }) => [source, destination],
          ),
          Arr.map(
            [layout.dataDir, layout.volumesDir, layout.backupsDir, layout.engineDir, layout.logDir],
            (directory) => [directory, directory],
          ),
        );
        yield* Installed.gatewayOf(node);
        const api = yield* Installed.v1(node.cookie);
        const me = yield* api.auth.me();
        assert.strictEqual(me.person.username, ADMIN.username);
        yield* Installed.doctorFindsNothing(node);
      }),
    );

    it.effect("keeps persistent data under its root, the gateway's logs readable by any user", () =>
      Effect.gen(function* () {
        const node = yield* Installation;
        const fs = yield* FileSystem.FileSystem;
        const outside = yield* Effect.filter(Installed.OUTSIDE_ROOT, (path) => fs.exists(path));
        assert.deepStrictEqual(outside, []);
        const dirs = ["", "data", "volumes", "backups", "engine", "logs"];
        const modes = yield* Effect.forEach(
          [...dirs, "logs/gateway"],
          (dir) =>
            Effect.map(fs.stat(`${node.root}/${dir}`), (info) => (info.mode & 0o777).toString(8)),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(modes, ["711", "700", "700", "700", "700", "755", "755"]);
        const sockets = yield* fs.readDirectory(`${node.layout.stateDir}/gateway`);
        assert.include(sockets, `${node.installation}.admin.sock`);
        // A log shipper as nobody: it reads the logs, and lists nothing else.
        const nobody = (...args: ReadonlyArray<string>) =>
          Lab.hostRun("setpriv", ["--reuid=65534", "--regid=65534", "--clear-groups", ...args]);
        for (const log of ["access.log", "tls.log"]) {
          const read = yield* nobody("cat", `${node.root}/logs/gateway/${log}`);
          assert.strictEqual(read.code, 0, read.output);
        }
        for (const dir of [node.root, node.data, `${node.layout.stateDir}/gateway`]) {
          const listed = yield* nobody("ls", dir);
          assert.notStrictEqual(listed.code, 0, `${dir}: ${listed.output}`);
        }
      }),
    );

    it.effect("restores a store gone bad with `alloco recover restore-db`, then boots on it", () =>
      Effect.gen(function* () {
        const node = yield* Installation;
        const fs = yield* FileSystem.FileSystem;
        yield* Installed.stop(node);
        const database = `${node.data}/alloco.db`;
        yield* fs.writeFileString(database, "not a database: the lab broke it");
        yield* Effect.forEach(
          ["-wal", "-shm"],
          (suffix) => fs.remove(`${database}${suffix}`, { force: true }),
          { concurrency: 1, discard: true },
        );
        const sick = yield* Installed.run(node, ["recover", "doctor"]);
        assert.notStrictEqual(sick.code, 0, sick.output);

        const restored = yield* Installed.run(node, [
          "recover",
          "restore-db",
          "--backup",
          node.backup,
        ]);
        assert.strictEqual(restored.code, 0, restored.output);
        assert.include(restored.output, node.backup);
        // Not revoked here: the next labs still sign in with the session from before.
        assert.include(restored.output, "--revoke-credentials");
        yield* Installed.start(node);
        yield* Installed.ready;
        const cookie = yield* Installed.signIn(node.password);
        const api = yield* Installed.v1(cookie);
        const projects = yield* api.catalog.listProjects({ params: { orgId: node.org } });
        assert.deepStrictEqual(
          Arr.map(projects.projects, (project) => project.name),
          [PROJECT],
        );
        yield* Installed.doctorFindsNothing(node);
      }),
    );

    it.effect("refuses to start on a data directory gone from under it, never making one", () =>
      Effect.gen(function* () {
        const node = yield* Installation;
        const fs = yield* FileSystem.FileSystem;
        const away = `${node.data}.unmounted`;
        yield* Installed.stop(node);
        yield* fs.rename(node.data, away);
        const refused = yield* Installed.run(node, ["node", "start", NAME]);
        const exists = yield* fs.exists(node.data);
        yield* fs.rename(away, node.data);
        assert.notStrictEqual(refused.code, 0, refused.output);
        assert.isFalse(exists, "an empty data directory was made");
        const running = yield* Installed.nodeRuns;
        assert.isFalse(running);
        yield* Installed.start(node);
        yield* Installed.ready;
        yield* Installed.doctorFindsNothing(node);
      }),
    );

    it.effect("survives containerd restarting under it, and comes back when its process dies", () =>
      Effect.gen(function* () {
        const node = yield* Installation;
        const gateway = yield* Installed.gatewayOf(node);
        yield* Lab.restartContainerd;
        yield* Installed.ready;
        yield* Effect.flatMap(Installed.nodeContainer, Lab.kill);
        yield* Installed.ready;
        // The admin socket outlived the node: Caddy keeps running, and takes the node's config again.
        yield* Lab.eventually(
          Effect.gen(function* () {
            const readiness = yield* Effect.flatMap(Installed.v1(), (api) => api.health.ready());
            const check = readiness.checks.find(({ name }) => name === "gateway");
            assert.include(check?.detail ?? "", "Serving configuration");
          }),
          { within: "10 seconds" },
        );
        const after = yield* Installed.gatewayOf(node);
        assert.strictEqual(after, gateway);
        // The session from before still holds.
        const api = yield* Installed.v1(node.cookie);
        yield* api.auth.me();
        yield* Installed.doctorFindsNothing(node);
      }),
    );

    it.effect("leaves no server paused, whatever stops during a backup's copy", () =>
      Effect.gen(function* () {
        const node = yield* Installation;
        const api = yield* Installed.v1(node.cookie);
        const { projects } = yield* api.catalog.listProjects({ params: { orgId: node.org } });
        const [project] = projects;
        if (project === undefined) return yield* Effect.die("the install made no project");
        const params = { projectId: project.id };
        const image = yield* Lab.alpineRuntime;
        const { unit } = yield* api.catalog.createUnit({
          params,
          payload: {
            name: "world",
            kind: "app",
            process: {
              image,
              user: {
                uid: Ownership.containerUid(1000),
                gid: Ownership.containerGid(1000),
              },
              // Many small files, which take a copy seconds.
              cmd: ["sh", "-c", `${MANY_FILES}; touch /data/written; sleep 3600`],
            },
            mounts: [{ create: { name: "world", capBytes: 1024 * 1024 * 1024 }, target: "/data" }],
            start: true,
          },
        });
        const server = `labels."${Label.unit}"==${unit.id}`;
        const container = yield* Lab.eventually(
          Lab.ctr(["containers", "ls", "-q", server]).pipe(
            Effect.map(Str.trim),
            Effect.filterOrFail(Str.isNonEmpty),
          ),
        );
        yield* Lab.eventually(Lab.exec(container, ["test", "-e", "/data/written"]), {
          within: "2 minutes",
        });
        const fs = yield* FileSystem.FileSystem;
        const frozen = Effect.map(
          fs.readFileString(`/sys/fs/cgroup/alloco/${container}/cgroup.events`),
          Str.includes("frozen 1"),
        );
        const once = (wanted: boolean, within: Duration.Input) =>
          Lab.eventually(
            Effect.filterOrFail(frozen, (now) => now === wanted),
            { every: "10 millis", within },
          );
        const { volumes } = yield* api.storage.listVolumes({ params });
        const [volume] = volumes;
        if (volume === undefined) return yield* Effect.die("the server has no volume");
        const nodePid = Effect.map(
          Effect.flatMap(Installed.nodeContainer, (id) =>
            Lab.host("sh", ["-c", `ctr tasks ls | awk '$1 == "${id}" { print $2 }'`]),
          ),
          Str.trim,
        );
        const containerd = (signal: string) =>
          Lab.host("systemctl", ["kill", `--signal=${signal}`, "--kill-whom=main", "containerd"]);
        const fates = [
          {
            what: "the node",
            stop: Installed.stop(node),
            back: Installed.start(node),
          },
          {
            what: "a containerd that hangs",
            stop: containerd("SIGSTOP"),
            back: containerd("SIGCONT"),
          },
          {
            what: "containerd, then the node",
            stop: Effect.flatMap(nodePid, (pid) =>
              Lab.host("sh", ["-c", `systemctl stop containerd; kill -TERM ${pid}`]),
            ),
            back: Lab.host("systemctl", ["start", "containerd"]),
          },
        ];
        for (const { what, stop, back } of fates) {
          const { operationId } = yield* api.backups.backUpVolume({
            params: { volumeId: volume.id },
            query: {},
          });
          yield* once(true, "1 minute");
          const [resumed] = yield* Effect.all(
            [Effect.timed(Effect.exit(once(false, "30 seconds"))), Effect.exit(stop)],
            { concurrency: "unbounded" },
          );
          yield* back;
          yield* Installed.ready;
          const [paused, exit] = resumed;
          yield* Effect.logInfo(
            `without ${what}, the server was paused ${Duration.format(paused)}`,
          );
          assert.isTrue(Exit.isSuccess(exit), what);
          assert.isBelow(Duration.toSeconds(paused), 21, what);
          yield* Lab.eventually(
            Effect.filterOrFail(
              api.operations.getOperation({ params: { operationId } }),
              ({ operation: { state } }) => state !== "running",
            ),
            { within: "2 minutes" },
          );
          const after = yield* frozen;
          assert.isFalse(after, what);
        }
      }),
    );

    it.effect("finds a node that containerd does not watch, and has it watched again", () =>
      Effect.gen(function* () {
        const node = yield* Installation;
        const id = yield* Installed.nodeContainer;
        yield* Lab.ctr(["containers", "label", id, "containerd.io/restart.status="]);
        const sick = yield* Installed.run(node, ["recover", "doctor"]);
        assert.include(sick.output, `containerd does not watch container ${NAME}`);
        const started = yield* Installed.run(node, ["node", "start"]);
        assert.include(started.output, `${NAME} runs, and restarts after a crash or a reboot`);
        yield* Installed.doctorFindsNothing(node);
        yield* Effect.flatMap(Installed.nodeContainer, Lab.kill);
        yield* Installed.ready;
      }),
    );

    it.effect(
      "puts the node's own alloco on the PATH, which knows its node and who updates it",
      () =>
        Effect.gen(function* () {
          const node = yield* Installation;
          const command = (...args: ReadonlyArray<string>) => Lab.hostRun("alloco", args);
          const which = yield* Lab.hostRun("readlink", ["-f", Installed.LINK]);
          assert.strictEqual(Str.trim(which.output), node.layout.binary);
          const readiness = yield* Effect.flatMap(Installed.v1(), (api) => api.health.ready());
          const version = yield* command("--version");
          assert.strictEqual(Str.trim(version.output), `alloco v${readiness.version}`);
          const asNobody = (...args: ReadonlyArray<string>) =>
            Lab.hostRun("setpriv", ["--reuid=65534", "--regid=65534", "--clear-groups", ...args]);
          const nobody = yield* asNobody("alloco", "--version");
          assert.strictEqual(nobody.output, version.output, "any user may run it");

          for (const refused of [
            yield* command("self-update"),
            yield* asNobody("alloco", "self-update"),
          ]) {
            assert.notStrictEqual(refused.code, 0);
            assert.include(refused.output, `belongs to the node in ${node.root}`);
          }

          const fs = yield* FileSystem.FileSystem;
          const elsewhere = yield* Lab.scratch("copy-");
          const copy = `${elsewhere}/alloco`;
          yield* fs.copyFile(node.layout.binary, copy);
          const standalone = yield* Lab.hostRun("env", [
            "ALLOCO_RELEASES_URL=http://127.0.0.1:1",
            copy,
            "self-update",
          ]);
          assert.include(standalone.output, "127.0.0.1:1 does not answer", "it may update itself");
          const nodeless = yield* Lab.hostRun(copy, ["update", "status"]);
          assert.include(nodeless.output, "--data-dir");
          const status = yield* command("update", "status");
          assert.include(status.output, "no update recorded");
          const doctor = yield* command("recover", "doctor");
          assert.strictEqual(doctor.code, 0, doctor.output);

          const before = yield* Installed.nodeContainer;
          const again = yield* command("install", "--reconfigure", "--node-addresses", "127.0.0.1");
          assert.strictEqual(again.code, 0, again.output);
          const after = yield* Installed.nodeContainer;
          assert.notStrictEqual(after, before);
          yield* Installed.ready;
          yield* Installed.gatewayOf(node);
          yield* Installed.doctorFindsNothing(node);
        }),
    );

    it.effect("keeps every secret it was given out of its logs", () =>
      Effect.gen(function* () {
        const node = yield* Installation;
        const fs = yield* FileSystem.FileSystem;
        const gateway = yield* Installed.gatewayOf(node);
        const own = yield* Installed.run(node, ["recover", "logs"]);
        assert.include(own.output, "node.boot", "the node's own log was read");
        const nodeLogs = yield* Installed.run(node, ["node", "logs", NAME]);
        const gatewayLogs = yield* Installed.run(node, ["node", "logs", "gateway"]);
        assert.strictEqual(gatewayLogs.code, 0, gatewayLogs.output);
        assert.include(
          gatewayLogs.output,
          `last lines of ${node.layout.engineDir}/logs/${gateway}/`,
        );
        const logDir = `${node.root}/logs`;
        const files = (yield* fs.exists(logDir))
          ? yield* fs.readDirectory(logDir, { recursive: true })
          : [];
        const written = yield* Effect.forEach(
          files,
          (file) => fs.readFileString(`${logDir}/${file}`).pipe(Effect.orElseSucceed(() => "")),
          { concurrency: 1 },
        );
        assert.include(node.words, `http://127.0.0.1:${PORT}/bootstrap#code=${node.bootstrapCode}`);
        const sources: ReadonlyArray<readonly [string, string]> = [
          ["install.sh", node.words],
          ["alloco node logs", nodeLogs.output],
          ["the gateway's output", gatewayLogs.output],
          ["alloco recover logs", own.output],
          [logDir, Arr.join(written, "\n")],
        ];
        const key = yield* fs.readFileString(`${node.data}/master.key`);
        const secrets: ReadonlyArray<readonly [string, string]> = [
          ["the admin's password", node.password],
          ["the bootstrap code", node.bootstrapCode],
          ["master.key", Str.trim(key)],
          ["the session cookie", node.cookie],
        ];
        // Named, never shown: a failure must not print the secret it found.
        // install.sh prints the one-time setup link with the bootstrap code; logs never contain it.
        const leaks = Arr.flatMap(secrets, ([secret, value]) =>
          Arr.flatMap(sources, ([source, text]) =>
            secret === "the bootstrap code" && source === "install.sh"
              ? []
              : Str.includes(value)(text)
                ? [`${secret} in ${source}`]
                : [],
          ),
        );
        assert.deepStrictEqual(leaks, []);
      }),
    );
  },
);
