/**
 * Git builds on quota'd disks against the live kernel. The node's volumes sit on a loop-mounted
 * XFS with project quotas (skipped without `xfsprogs`); a git server in the lab answers HTTPS on
 * the builds network under two names, from a repository with a tag, a submodule and a Dockerfile
 * per branch, the fetch trusting its CA through an image built from alloco's. A build runs
 * rootless BuildKit on its capped scratch and its project's capped cache; a second one reuses the
 * cache; a third grows it past a quarter of the disk and is trimmed back to it; a RUN step cannot
 * leave its quota project and
 * meets ENOSPC at the cap, which the node reports as the build running out of disk and answers
 * by dropping the cache; a submodule on another host never sees the token; cleanup and project
 * deletion take what they should, by the kernel's count.
 */
import { Gateway, type Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import { as } from "#api/TestHttp.ts";
import * as BuildObjects from "#builds/BuildObjects.ts";
import { Builds } from "#builds/Builds.ts";
import { canonicalJson } from "#engine/CanonicalJson.ts";
import { Engine } from "#engine/Engine.ts";
import { EngineWatcher } from "#lifecycle/EngineWatcher.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import * as TestStore from "#store/TestStore.ts";

import * as TestNode from "../TestNode.ts";
import * as Lab from "./Lab.ts";
import { xfsProject, xfsWithProjectQuotas } from "./Xfs.ts";

const GiB = 1024 ** 3;
const DISK = 2 * GiB;
const PORT = 8443;
const HOST = "git.alloco-lab.test";
const OTHER = "other.alloco-lab.test";
const TOKEN = "lab-git-token";
const TREE = Schema.Struct({ owner_id: Schema.String, quota_project_id: Schema.Int });
/** What the git server logs of each request. */
const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ host: Schema.String, auth: Schema.Boolean })),
);

/** Smart HTTP over TLS: `git http-backend` behind Basic auth, one root per host name. */
const SERVER = String.raw`
import * as fs from "node:fs";
import * as https from "node:https";
import { spawn } from "node:child_process";
const [root, key, cert, token, log] = process.argv.slice(2);
const expected = "Basic " + Buffer.from("x-access-token:" + token).toString("base64");
https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
  const host = (req.headers.host ?? "").split(":")[0];
  const auth = req.headers.authorization;
  fs.appendFileSync(log, JSON.stringify({ host, url: req.url, auth: auth !== undefined }) + "\n");
  if (auth !== expected) {
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="lab"' });
    res.end();
    return;
  }
  const url = new URL(req.url, "https://lab");
  const child = spawn("git", ["http-backend"], {
    env: {
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: root + "/" + host,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: decodeURIComponent(url.pathname),
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
      GIT_PROTOCOL: req.headers["git-protocol"] ?? "",
      REMOTE_USER: "lab",
    },
  });
  req.pipe(child.stdin);
  let head = Buffer.alloc(0);
  let headed = false;
  child.stdout.on("data", (chunk) => {
    if (headed) return void res.write(chunk);
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return;
    let status = 200;
    const headers = {};
    for (const line of head.subarray(0, end).toString().split("\r\n")) {
      const at = line.indexOf(":");
      const name = line.slice(0, at);
      const value = line.slice(at + 1).trim();
      if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
      else headers[name] = value;
    }
    res.writeHead(status, headers);
    headed = true;
    res.write(head.subarray(end + 4));
  });
  child.stdout.on("end", () => res.end());
}).listen(${PORT});
`;

const MAIN_DOCKERFILE = `FROM alpine:3.21
RUN apk add --no-cache git
WORKDIR /src
COPY . .
RUN git config --global --add safe.directory '*' \\
  && echo "rev=$(git rev-parse HEAD)" \\
  && echo "describe=$(git describe --tags)" \\
  && echo "sub=$(cat lib/sub.txt)"
`;

/**
 * A RUN step that tries to leave its quota project (busybox `chattr` exits 0 whatever the kernel
 * says, so `lsattr` reports where the file ended up), then allocates extents past the cap without
 * dirtying gigabytes of buffered page cache that can OOM-kill the builder container.
 */
const FULL_DOCKERFILE = `FROM alpine:3.21
RUN touch /mine; chattr -p 7 /mine; chattr -P /; echo "project=$(lsattr -p /mine | cut -d ' ' -f 1)"
RUN i=0; while [ "$i" -lt 48 ]; do fallocate -l 67108864 "/fill.$i" || break; i=$((i+1)); done; echo "filled=$i"; exit 1
`;

/** A layer that grows the cache past what is kept between builds, slowly enough to watch. */
const BLOAT_DOCKERFILE = `FROM alpine:3.21
RUN fallocate -l 671088640 /blob && sleep 3
`;

const git = (dir: string, args: ReadonlyArray<string>) =>
  Lab.host("git", ["-C", dir, "-c", "user.name=lab", "-c", "user.email=lab@alloco.test", ...args]);

/** Writes `files` into the work tree at `dir` and commits them all. */
const commit = Effect.fn("commit")(function* (
  dir: string,
  message: string,
  files: Readonly<Record<string, string>>,
) {
  const fs = yield* FileSystem.FileSystem;
  for (const [path, content] of Object.entries(files)) {
    yield* fs.makeDirectory(`${dir}/${path}`.replace(/\/[^/]*$/u, ""), { recursive: true });
    yield* fs.writeFileString(`${dir}/${path}`, content);
  }
  yield* git(dir, ["add", "--all"]);
  yield* git(dir, ["commit", "--quiet", "--message", message]);
  const made = yield* git(dir, ["rev-parse", "HEAD"]);
  return Str.trim(made);
});

/** A submodule at `lib`, recorded at `sub`'s commit and fetched from `url`. */
const withSubmodule = Effect.fn("withSubmodule")(function* (dir: string, url: string, sub: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(
    `${dir}/.gitmodules`,
    `[submodule "lib"]\n\tpath = lib\n\turl = ${url}\n`,
  );
  yield* git(dir, ["update-index", "--add", "--cacheinfo", `160000,${sub},lib`]);
  yield* git(dir, ["add", ".gitmodules"]);
  yield* git(dir, ["commit", "--quiet", "--message", `lib from ${url}`]);
});

/**
 * The repositories the server answers, under `root/<host>/`: `app.git` (branches `main`, `full`,
 * `bloat`, `foreign` and `linked`, tag `v1.0.0` one commit behind `main`) and `sub.git` on both
 * hosts.
 */
const repositories = Effect.fn("repositories")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const work = `${root}/work`;
  yield* fs.makeDirectory(`${work}/sub`, { recursive: true });
  yield* git(`${work}/sub`, ["init", "--quiet", "--initial-branch", "main"]);
  const sub = yield* commit(`${work}/sub`, "sub", { "sub.txt": "from the submodule\n" });
  yield* fs.makeDirectory(`${work}/app`);
  const app = `${work}/app`;
  yield* git(app, ["init", "--quiet", "--initial-branch", "main"]);
  yield* commit(app, "first", { Dockerfile: MAIN_DOCKERFILE, "README.md": "lab\n" });
  yield* git(app, ["tag", "--annotate", "v1.0.0", "--message", "v1.0.0"]);
  yield* withSubmodule(app, `https://${HOST}:${PORT}/sub.git`, sub);
  yield* git(app, ["checkout", "--quiet", "-b", "full"]);
  yield* commit(app, "full", { Dockerfile: FULL_DOCKERFILE });
  yield* git(app, ["checkout", "--quiet", "main"]);
  yield* git(app, ["checkout", "--quiet", "-b", "bloat"]);
  yield* commit(app, "bloat", { Dockerfile: BLOAT_DOCKERFILE });
  yield* git(app, ["checkout", "--quiet", "main"]);
  yield* git(app, ["checkout", "--quiet", "-b", "foreign"]);
  yield* withSubmodule(app, `https://${OTHER}:${PORT}/sub.git`, sub);
  yield* git(app, ["checkout", "--quiet", "main"]);
  yield* git(app, ["checkout", "--quiet", "-b", "linked"]);
  yield* fs.symlink(".", `${app}/ctx`);
  yield* git(app, ["add", "ctx"]);
  yield* git(app, ["commit", "--quiet", "--message", "a context that is a symlink"]);
  yield* git(app, ["checkout", "--quiet", "main"]);
  const main = yield* git(app, ["rev-parse", "main"]);
  const head = Str.trim(main);
  for (const host of [HOST, OTHER]) {
    yield* fs.makeDirectory(`${root}/${host}`, { recursive: true });
    yield* Lab.host("git", [
      "clone",
      "--quiet",
      "--bare",
      `${work}/sub`,
      `${root}/${host}/sub.git`,
    ]);
  }
  yield* Lab.host("git", ["clone", "--quiet", "--bare", app, `${root}/${HOST}/app.git`]);
  // As GitHub does: the fetch asks for the commit's history without trees.
  for (const bare of [`${HOST}/app.git`, `${HOST}/sub.git`, `${OTHER}/sub.git`]) {
    yield* git(`${root}/${bare}`, ["config", "uploadpack.allowFilter", "true"]);
  }
  return { head };
});

/** A CA and the server certificate it signs for both host names. */
const certificates = Effect.fn("certificates")(function* (dir: string) {
  yield* Lab.host("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=alloco lab CA",
    "-keyout",
    `${dir}/ca.key`,
    "-out",
    `${dir}/ca.pem`,
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,keyCertSign",
  ]);
  yield* Lab.host("openssl", [
    "req",
    "-new",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-subj",
    `/CN=${HOST}`,
    "-keyout",
    `${dir}/key.pem`,
    "-out",
    `${dir}/server.csr`,
  ]);
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(
    `${dir}/san.ext`,
    `subjectAltName=DNS:${HOST},DNS:${OTHER}\nextendedKeyUsage=serverAuth\n`,
  );
  yield* Lab.host("openssl", [
    "x509",
    "-req",
    "-in",
    `${dir}/server.csr`,
    "-CA",
    `${dir}/ca.pem`,
    "-CAkey",
    `${dir}/ca.key`,
    "-CAcreateserial",
    "-days",
    "1",
    "-extfile",
    `${dir}/san.ext`,
    "-out",
    `${dir}/cert.pem`,
  ]);
  return yield* fs.readFileString(`${dir}/ca.pem`);
});

/** Alloco's image, its git trusting the lab's CA. */
const trustingWorker = Effect.fn("trustingWorker")(function* (ca: string) {
  // BuildKit resolves a FROM by name, not by a bare image id.
  const { workerImage: worker } = yield* Lab.settings;
  return yield* Lab.build(
    "alloco-lab/worker-lab-ca",
    `FROM ${worker}\nCOPY <<'PEM' /etc/alloco-lab/ca.pem\n${ca}PEM\nENV GIT_SSL_CAINFO=/etc/alloco-lab/ca.pem\n`,
  );
});

/** The git server, on the builds network under both names, for the scope. */
const gitServer = Effect.fn("gitServer")(function* (dir: string, image: string) {
  const engine = yield* Engine;
  const network = yield* BuildObjects.ensureNetwork(engine);
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(`${dir}/server.mjs`, SERVER);
  yield* fs.writeFileString(`${dir}/requests.log`, "");
  const name = `alloco-lab-git-${engine.installation}`;
  yield* Effect.acquireRelease(
    Lab.docker([
      "run",
      "--detach",
      "--name",
      name,
      "--user",
      "0:0",
      "--network",
      network,
      "--network-alias",
      HOST,
      "--network-alias",
      OTHER,
      "--volume",
      `${dir}:/lab`,
      "--entrypoint",
      "node",
      image,
      "/lab/server.mjs",
      "/lab",
      "/lab/key.pem",
      "/lab/cert.pem",
      TOKEN,
      "/lab/requests.log",
    ]),
    () => Effect.ignore(Lab.docker(["rm", "--force", name])),
  );
  return `${dir}/requests.log`;
});

/** The quota id `owner`'s build directory holds, by the node's table. */
const quotaIdOf = Effect.fn("quotaIdOf")(function* (owner: string) {
  const rows = yield* ReadDb.use((readDb) =>
    readDb.read(
      SqlClient.SqlClient.use((sql) =>
        sql`SELECT owner_id, quota_project_id FROM build_quota`.pipe(Rows.all(TREE)),
      ),
    ),
  );
  return Arr.findFirst(rows, (row) => row.owner_id === owner).pipe((found) =>
    found._tag === "Some" ? found.value.quota_project_id : undefined,
  );
});

layer(TestStore.platform, { excludeTestServices: true })("Lab: build disks", (it) => {
  it.effect(
    "builds on quota'd scratch and a warm, bounded cache the kernel caps, with .git and submodules",
    (ctx) =>
      Effect.gen(function* () {
        const mount = yield* xfsWithProjectQuotas(ctx, "8G");
        const store = yield* TestStore.dataDir;
        const served = yield* Lab.scratch("git-");
        const ca = yield* certificates(served);
        const { head } = yield* repositories(served);
        const worker = yield* trustingWorker(ca);
        const fs = yield* FileSystem.FileSystem;
        yield* Lab.live(
          () =>
            Effect.scoped(
              Effect.gen(function* () {
                const requests = yield* gitServer(served, worker);
                const scene = yield* TestNode.signedIn("builds");
                const builds = yield* Builds;
                const runner = yield* OperationRunner;
                const settings = yield* scene.send("/v1/system/builds", {
                  method: "PUT",
                  cookie: scene.cookie,
                  json: {
                    cpuMillis: 2000,
                    memoryBytes: 2 * GiB,
                    diskBytes: DISK,
                    timeoutMinutes: 15,
                    revision: 1,
                  },
                });
                assert.strictEqual(settings.status, 200, canonicalJson(settings.json));
                const integration = yield* scene.send(`/v1/orgs/${scene.org}/integrations`, {
                  method: "POST",
                  cookie: scene.cookie,
                  json: {
                    name: "lab-git",
                    kind: "git",
                    address: `https://${HOST}:${PORT}`,
                    credential: TOKEN,
                  },
                });
                assert.strictEqual(integration.status, 201, canonicalJson(integration.json));
                const { id: integrationId } = yield* as(Gateway.Integration)(integration.json);
                const project = scene.project.id;
                const volumes = `${mount}/volumes`;
                const cacheDir = `${volumes}/.builds/cache/${project}`;

                const build = Effect.fn("build")(function* (
                  ref: string,
                  context?: string,
                  watch?: (id: Ids.BuildId) => Effect.Effect<void, never, ReadDb>,
                ) {
                  const { operationId, buildId } = yield* builds.create(scene.admin, project, {
                    repository: `https://${HOST}:${PORT}/app.git`,
                    ref,
                    integrationId,
                    ...(context === undefined ? {} : { context }),
                  });
                  const watching = yield* Effect.forkChild(
                    watch === undefined ? Effect.void : watch(buildId),
                  );
                  yield* runner.awaitOperation(operationId);
                  yield* Fiber.interrupt(watching);
                  const ended = (yield* builds.get(scene.admin, buildId)).value;
                  const log = yield* builds.log(scene.admin, buildId, undefined);
                  const text = Arr.join(
                    Arr.map(log.entries, (entry) => entry.text),
                    "\n",
                  );
                  yield* Effect.logInfo(`build ${ref}`, ended.state, ended.error, text);
                  return { id: buildId, build: ended, text };
                });

                // 1. A build on quota'd scratch and cache: .git, tags and the submodule are there.
                const first = yield* build("main");
                assert.strictEqual(first.build.state, "succeeded", first.build.error ?? "");
                assert.include(first.text, `rev=${head}`);
                assert.match(first.text, /describe=v1\.0\.0-1-g[0-9a-f]{7,}/u);
                assert.include(first.text, "sub=from the submodule");
                const cacheId = yield* quotaIdOf(project);
                assert.isAtLeast(cacheId ?? 0, 2 ** 30);
                if (cacheId === undefined) return;
                const cache = yield* xfsProject(mount, cacheId);
                assert.strictEqual(cache.hardBytes, DISK, "the kernel caps the cache");
                assert.isAtMost(cache.usedBytes, DISK / 4, "pruned to a quarter after the build");
                assert.isAbove(cache.usedBytes, 0, "the cache stays warm");
                // The scratch is gone with its build, and its id free.
                const firstScratch = yield* fs.exists(`${volumes}/.builds/scratch/${first.id}`);
                assert.isFalse(firstScratch);
                const firstId = yield* quotaIdOf(first.id);
                assert.isUndefined(firstId);

                // 2. The second build of the project reuses the warm cache.
                const second = yield* build("main");
                assert.strictEqual(second.build.state, "succeeded", second.build.error ?? "");
                assert.match(second.text, /RUN apk add --no-cache git\n#\d+ CACHED/u);
                const warm = yield* xfsProject(mount, cacheId);
                assert.isAtMost(warm.usedBytes, DISK / 4);

                // 3. A build that grows the cache past a quarter of the disk is trimmed back to
                // it, its scratch capped by the kernel while it runs.
                const peaks = { scratchHard: 0, cacheUsed: 0 };
                const sample = Effect.fn("sample")(function* (id: Ids.BuildId) {
                  const scratchId = yield* quotaIdOf(id);
                  if (scratchId !== undefined) {
                    const scratch = yield* Effect.exit(xfsProject(mount, scratchId));
                    if (Exit.isSuccess(scratch)) {
                      peaks.scratchHard = Math.max(peaks.scratchHard, scratch.value.hardBytes);
                    }
                  }
                  const growing = yield* Effect.exit(xfsProject(mount, cacheId));
                  if (Exit.isSuccess(growing)) {
                    peaks.cacheUsed = Math.max(peaks.cacheUsed, growing.value.usedBytes);
                  }
                });
                const watchDisks = (id: Ids.BuildId) =>
                  Lab.watch(Effect.ignore(sample(id)), "250 millis");
                const bloat = yield* build("bloat", undefined, watchDisks);
                assert.strictEqual(bloat.build.state, "succeeded", bloat.build.error ?? "");
                assert.strictEqual(peaks.scratchHard, DISK, "the kernel caps the scratch");
                assert.isAbove(peaks.cacheUsed, DISK / 4, "the cache grew past what it keeps");
                const trimmed = yield* xfsProject(mount, cacheId);
                assert.isAtMost(trimmed.usedBytes, DISK / 4, "and was trimmed back after");

                // 4. A RUN step cannot leave its quota project, and the kernel stops it at the cap.
                const full = yield* build("full");
                assert.strictEqual(full.build.state, "failed");
                assert.include(full.build.error ?? "", "The build ran out of its 2 GiB disk.");
                assert.match(
                  full.text,
                  /^#\d+ [\d.]+ chattr: setting project ID on \/mine: Invalid argument$/mu,
                );
                assert.match(
                  full.text,
                  /^#\d+ [\d.]+ chattr: setting flags on \/: Invalid argument$/mu,
                );
                assert.include(full.text, `project=${cacheId}\n`, "the file stayed in the cache's");
                assert.include(full.text, "No space left on device");
                const fullCache = yield* fs.exists(cacheDir);
                assert.isFalse(fullCache, "a full cache is dropped");
                const dropped = yield* xfsProject(mount, cacheId);
                assert.strictEqual(dropped.usedBytes, 0, "the kernel counts nothing left");

                // 5. A submodule on another host never sees the token.
                const foreign = yield* build("foreign");
                assert.strictEqual(foreign.build.state, "failed");
                const logged = yield* fs.readFileString(requests);
                const seen = yield* Effect.forEach(
                  Arr.filter(Str.split(logged, "\n"), Str.isNonEmpty),
                  (line) => decodeRequest(line),
                  { concurrency: 1 },
                );
                const other = Arr.filter(seen, (request) => request.host === OTHER);
                assert.isNotEmpty(other, "git asked the other host");
                assert.isFalse(
                  Arr.some(other, (request) => request.auth),
                  "with no credential",
                );
                assert.isTrue(Arr.some(seen, (request) => request.host === HOST && request.auth));

                // 6. A context that is a symlink in the repository never reaches BuildKit.
                const linked = yield* build("linked", "ctx");
                assert.strictEqual(linked.build.state, "failed");
                assert.include(linked.build.error ?? "", "There is no directory ctx");

                // 7. Deleting the project takes its cache and frees its id.
                const again = yield* build("main");
                assert.strictEqual(again.build.state, "succeeded", again.build.error ?? "");
                const kept = yield* fs.exists(cacheDir);
                assert.isTrue(kept);
                const deleted = yield* scene.send(`/v1/projects/${project}`, {
                  method: "DELETE",
                  cookie: scene.cookie,
                });
                assert.isBelow(deleted.status, 300, canonicalJson(deleted.json));
                yield* (yield* EngineWatcher).reconcile;
                const deletedCache = yield* fs.exists(cacheDir);
                assert.isFalse(deletedCache, "the project's cache went with it");
                const deletedId = yield* quotaIdOf(project);
                assert.isUndefined(deletedId);
                const scratches = yield* fs.readDirectory(`${volumes}/.builds/scratch`);
                assert.deepStrictEqual(scratches, []);
                yield* Lab.noLockOrderViolations;
              }),
            ),
          { root: mount, store },
          { workerImage: worker },
        );
      }),
  );
});
