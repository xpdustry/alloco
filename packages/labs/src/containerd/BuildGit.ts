/** Git over HTTPS on the build network. Each node has its own network and CA. */
import { Ownership } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import * as BuildObjects from "@alloco/server/builds/BuildObjects.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Str from "effect/String";

import * as Lab from "./Lab.ts";

export const PORT = 8443;
export const HOST = "git.alloco-lab.test";
export const OTHER = "other.alloco-lab.test";

// Rootless BuildKit has its own image store. Ship the lab's existing tools
// with the Git context so a cold build doesn't have to pull from Docker Hub.
export const BASE = `FROM scratch
ADD tools.tar.gz /
`;

export const runtime = Effect.fn("BuildGit.runtime")(function* (app: string) {
  yield* Lab.toolsImage;
  yield* Lab.once({ image: Lab.TOOLS_TAG, mounts: [{ source: app, target: "/out" }] }, [
    "tar",
    "-czf",
    "/out/tools.tar.gz",
    "bin",
    "sbin",
    "etc",
    "lib",
    "usr",
    "var",
    "tmp",
  ]);
});

export const git = (dir: string, args: ReadonlyArray<string>) =>
  Lab.host("git", ["-C", dir, "-c", "user.name=lab", "-c", "user.email=lab@alloco.test", ...args]);

/** Writes `files` into the work tree at `dir` and commits them all. */
export const commit = Effect.fn("commit")(function* (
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

/** Smart HTTP over TLS: `git http-backend` with optional Basic auth, one root per host name. */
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
  if (token && auth !== expected) {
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

/** A CA and the server certificate it signs for both host names. */
export const certificates = Effect.fn("certificates")(function* (dir: string) {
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

/** Alloco's image, its git trusting the lab's CA, with the Bun that runs the lab's git server. */
export const trustingWorker = Effect.fn("trustingWorker")(function* (ca: string) {
  // BuildKit resolves a FROM by name, not by a bare image id.
  const { workerImage: worker, nodeImage } = yield* Lab.settings;
  // This image is unique to the temporary CA and cannot be reused by later runs.
  return yield* Effect.acquireRelease(
    Lab.build(
      "alloco-lab/worker-lab-ca",
      `FROM ${worker}\nCOPY --from=${nodeImage} /usr/local/bin/bun /usr/local/bin/bun\nCOPY <<'PEM' /etc/alloco-lab/ca.pem\n${ca}PEM\nENV GIT_SSL_CAINFO=/etc/alloco-lab/ca.pem\n`,
    ),
    (id) => Effect.ignore(Lab.removeImage(id)),
  );
});

/** The git server, on the builds network under both names, for the scope. */
export const gitServer = Effect.fn("gitServer")(function* (
  dir: string,
  image: string,
  token: string,
) {
  const engine = yield* Engine;
  const network = yield* BuildObjects.ensureNetwork(engine);
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(`${dir}/server.mjs`, SERVER);
  yield* fs.writeFileString(`${dir}/requests.log`, "");
  const name = `alloco-lab-git-${engine.installation}`;
  yield* Effect.acquireRelease(
    engine.createContainer({
      name,
      kind: "server",
      image,
      user: { uid: Ownership.containerUid(0), gid: Ownership.containerGid(0) },
      entrypoint: ["bun"],
      cmd: ["/lab/server.mjs", "/lab", "/lab/key.pem", "/lab/cert.pem", token, "/lab/requests.log"],
      resources: { cpuMillis: 1000, memoryBytes: 512 * 1024 * 1024 },
      mounts: [{ type: "folder", source: dir, target: "/lab" }],
      network: { mode: "bridge", network, aliases: [HOST, OTHER] },
    }),
    (id) => Effect.ignore(engine.removeContainer(id, { force: true })),
  ).pipe(Effect.tap((id) => engine.startContainer(id)));
  return `${dir}/requests.log`;
});
