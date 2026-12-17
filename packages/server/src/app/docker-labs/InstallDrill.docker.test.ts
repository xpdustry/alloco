/**
 * The node as an operator installs it, where every other lab assembles it in-process: `install.sh`
 * from a digest-pinned release manifest, the first admin through `bootstrap.code`, and the recovery
 * command the install's closing words print (`Installed.ts`). On that node: `alloco recover
 * restore-db` over a store gone bad, Docker's daemon stopped and started under it, and no secret
 * set along the way in any log. The updater, doctor's findings, crashes and gateway recovery have
 * labs and unit tests of their own.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Str from "effect/String";

import { ADMIN } from "#access/TestAccess.ts";
import { layoutOf } from "#system/InstallSettings.ts";

import * as Installed from "./Installed.ts";
import { Installation, NAME, PORT, PROJECT } from "./Installed.ts";
import * as Lab from "./Lab.ts";

const platform = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer);

layer(Layer.provideMerge(Installed.layer, platform), { excludeTestServices: true })(
  "Lab: the operator's install",
  (it) => {
    it.effect("installs from a digest-pinned manifest, and doctor finds nothing wrong", () =>
      Effect.gen(function* () {
        const node = yield* Installation;
        assert.include(node.words, `alloco runs as container ${NAME} on 127.0.0.1:${PORT}`);
        assert.include(node.words, "alloco recover logs --data-dir /data");
        assert.include(node.words, node.image);
        const running = yield* Lab.inspect(NAME);
        assert.isTrue(running.State.Running);
        assert.strictEqual(running.HostConfig.RestartPolicy.Name, "always");
        assert.strictEqual(running.HostConfig.NetworkMode, "host");
        // A node can answer healthz while it cannot serve requests.
        const probe = yield* Lab.docker([
          "inspect",
          "--format",
          "{{json .Config.Healthcheck.Test}}",
          NAME,
        ]);
        assert.include(probe, "/v1/readyz");
        const root = node.data.slice(0, -"/data".length);
        assert.deepStrictEqual(
          Arr.map(running.HostConfig.Mounts ?? [], (mount) => [
            mount.Type,
            mount.Source,
            mount.Target,
            mount.BindOptions?.CreateMountpoint ?? false,
          ]),
          [
            ["bind", node.data, "/data", false],
            ["bind", `${root}/volumes`, `${root}/volumes`, false],
            ["bind", `${root}/backups`, `${root}/backups`, false],
          ],
        );
        // The managed files outside volumes: in memory under /run, bound as Docker makes it again.
        const { managedDir } = layoutOf(root);
        assert.include(running.HostConfig.Binds ?? [], `${managedDir}:${managedDir}`);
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
        const dirs = ["", "data", "volumes", "backups", "run", "run/gateway", "logs"];
        const modes = yield* Effect.forEach(
          [...dirs, "logs/gateway"],
          (dir) =>
            Effect.map(fs.stat(`${node.root}/${dir}`), (info) => (info.mode & 0o777).toString(8)),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(modes, ["711", "700", "700", "700", "700", "700", "755", "755"]);
        const sockets = yield* fs.readDirectory(`${node.root}/run/gateway`);
        assert.include(sockets, `${node.installation}.admin.sock`);
        // A log shipper as nobody: it reads the logs, and lists nothing else.
        const nobody = (...args: ReadonlyArray<string>) =>
          Lab.hostRun("setpriv", ["--reuid=65534", "--regid=65534", "--clear-groups", ...args]);
        for (const log of ["access.log", "tls.log"]) {
          const read = yield* nobody("cat", `${node.root}/logs/gateway/${log}`);
          assert.strictEqual(read.code, 0, read.output);
        }
        for (const dir of ["", "/data", "/run/gateway"]) {
          const listed = yield* nobody("ls", `${node.root}${dir}`);
          assert.notStrictEqual(listed.code, 0, `${dir}: ${listed.output}`);
        }
      }),
    );

    it.effect("restores a store gone bad with `alloco recover restore-db`, then boots on it", () =>
      Effect.gen(function* () {
        const node = yield* Installation;
        const fs = yield* FileSystem.FileSystem;
        yield* Lab.docker(["stop", NAME]);
        const database = `${node.data}/alloco.db`;
        yield* fs.writeFileString(database, "not a database: the lab broke it");
        yield* Effect.forEach(
          ["-wal", "-shm"],
          (suffix) => fs.remove(`${database}${suffix}`, { force: true }),
          { concurrency: 1, discard: true },
        );
        const sick = yield* Installed.recover(node, ["doctor"]);
        assert.notStrictEqual(sick.code, 0, sick.output);

        const restored = yield* Installed.recover(node, ["restore-db", "--backup", node.backup]);
        assert.strictEqual(restored.code, 0, restored.output);
        assert.include(restored.output, node.backup);
        // Not revoked here: the next labs still sign in with the session from before.
        assert.include(restored.output, "--revoke-credentials");
        yield* Lab.docker(["start", NAME]);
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
        yield* Lab.docker(["stop", NAME]);
        yield* fs.rename(node.data, away);
        const refused = yield* Lab.dockerRun(["start", NAME]);
        const exists = yield* fs.exists(node.data);
        yield* fs.rename(away, node.data);
        assert.notStrictEqual(refused.code, 0, refused.output);
        assert.isFalse(exists, "Docker made an empty data directory");
        assert.isFalse((yield* Lab.inspect(NAME)).State.Running);
        yield* Lab.docker(["start", NAME]);
        yield* Installed.ready;
        yield* Installed.doctorFindsNothing(node);
      }),
    );

    it.effect("comes back by itself when Docker's daemon stops and starts under it", (ctx) =>
      Effect.gen(function* () {
        const node = yield* Installation;
        const restart = yield* Lab.dockerdRestart;
        if (Option.isNone(restart)) {
          return yield* Effect.sync(() =>
            ctx.skip(
              "needs ALLOCO_LAB_DOCKERD_CONTROL or systemd's docker unit to restart dockerd",
            ),
          );
        }
        yield* Lab.host(restart.value.command, restart.value.args);
        yield* Installed.ready;
        // Its admin socket outlived the gateway on disk: Caddy rebinds it, and takes the node's config.
        const readiness = yield* Effect.flatMap(Installed.v1(), (api) => api.health.readyz());
        const gatewayCheck = Arr.findFirst(readiness.checks, (check) => check.name === "gateway");
        assert.include(Option.getOrUndefined(gatewayCheck)?.detail ?? "", "Serving configuration");
        const running = yield* Lab.inspect(NAME);
        assert.isTrue(running.State.Running);
        assert.strictEqual(running.HostConfig.RestartPolicy.Name, "always");
        yield* Lab.eventually(Installed.gatewayOf(node), { within: "2 minutes" });
        // The session from before Docker went away still holds.
        const api = yield* Installed.v1(node.cookie);
        yield* api.auth.me();
        yield* Installed.doctorFindsNothing(node);
      }),
    );

    it.effect("keeps every secret it was given out of its logs", () =>
      Effect.gen(function* () {
        const node = yield* Installation;
        const fs = yield* FileSystem.FileSystem;
        const gateway = yield* Installed.gatewayOf(node);
        const own = yield* Lab.docker([
          "run",
          "--rm",
          "--volume",
          `${node.data}:/data:ro`,
          node.image,
          "alloco",
          "recover",
          "logs",
          "--data-dir",
          "/data",
        ]);
        assert.include(own, "node.boot", "the node's own log was read");
        const nodeLogs = yield* Lab.dockerRun(["logs", NAME]);
        const gatewayLogs = yield* Lab.dockerRun(["logs", gateway]);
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
          [`docker logs ${NAME}`, nodeLogs.output],
          ["docker logs of the gateway", gatewayLogs.output],
          ["alloco recover logs", own],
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
