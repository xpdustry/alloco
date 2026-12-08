/**
 * A node as an operator gets one, for `InstallDrill.docker.test.ts`: `install.sh`, stamped with a
 * release manifest naming this checkout's alloco and gateway images by digest in a loopback
 * registry, the first admin made through `bootstrap.code`, a project and a system backup. Gone with
 * its layer: every container, network and volume of the installation, and its host directories.
 */
import * as NodeSqlite from "node:sqlite";

import { Api, FileMode, type Ids, SESSION_COOKIE, VERSION } from "@alloco/contract";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { Cookies, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Str from "effect/String";

import { ADMIN } from "#access/TestAccess.ts";
import * as Crypto from "#crypto/Crypto.ts";
import { Label } from "#engine/Labels.ts";

import * as Lab from "./Lab.ts";

export const NAME = "alloco-lab-install";
export const PORT = 4188;
const BASE = `http://127.0.0.1:${PORT}`;
const REGISTRY = "alloco-lab-registry";
/** Loopback: Docker pushes to and pulls from it over plain HTTP. */
const REGISTRY_AT = "127.0.0.1:5123";
const SOCKET_MOUNT = "/host/docker-sock";
export const PROJECT = "install";
const GATEWAY_TAG = "alloco-lab/alloco-gateway:checkout";
/** Host paths outside the root an install once wrote and must not: refused if any already exists. */
export const OUTSIDE_ROOT = ["/run/alloco", "/var/log/alloco", "/etc/tmpfiles.d/alloco.conf"];

interface Shape {
  /** `--root`, which `install.sh` made. */
  readonly root: string;
  readonly data: string;
  readonly backups: string;
  readonly volumes: string;
  /** The alloco image as the manifest names it, by digest. */
  readonly image: string;
  /** What `install.sh` printed. */
  readonly words: string;
  readonly installation: string;
  readonly password: string;
  readonly bootstrapCode: string;
  readonly cookie: string;
  readonly org: Ids.OrgId;
  readonly backup: Ids.SystemBackupId;
}

export class Installation extends Context.Service<Installation, Shape>()(
  "alloco/app/Installation",
) {}

/** A `/v1` client as a browser on the node's loopback, signed in with `cookie` when given. */
export const v1 = (cookie?: string) =>
  HttpApiClient.make(Api, {
    baseUrl: BASE,
    transformClient: HttpClient.mapRequest(
      HttpClientRequest.setHeaders({
        origin: BASE,
        ...(cookie === undefined ? {} : { cookie: `${SESSION_COOKIE}=${cookie}` }),
      }),
    ),
  });

/** Signs the admin in with `password`: the session cookie's value. */
export const signIn = Effect.fn("Installed.signIn")(function* (password: string) {
  const api = yield* v1();
  const [, response] = yield* api.auth.login({
    payload: { username: ADMIN.username, password },
    responseMode: "decoded-and-response",
  });
  const cookie = Cookies.getValue(response.cookies, SESSION_COOKIE);
  if (Option.isNone(cookie)) return yield* Effect.die("login set no session cookie");
  return cookie.value;
});

/** The node answering ready as this checkout's version: Docker may take a while to bring it back. */
export const ready = Effect.flatMap(v1(), (api) =>
  Lab.eventually(api.health.readyz(), { within: "4 minutes", every: "1 second" }),
).pipe(
  Effect.map((readiness) => assert.strictEqual(readiness.version, VERSION)),
  Effect.tapError(() =>
    Effect.flatMap(Lab.dockerRun(["logs", "--tail", "40", NAME]), (logs) =>
      Effect.logError(`${NAME} never answered ready`, logs.output),
    ),
  ),
);

/**
 * `alloco recover …` as the install's closing words print it: the data, backups and volumes bound
 * at their host paths, the engine's socket directory read-only.
 */
export const recover = Effect.fn("Installed.recover")(function* (
  node: Shape,
  args: ReadonlyArray<string>,
) {
  const { socket } = yield* Lab.settings;
  const path = yield* Path.Path;
  return yield* Lab.dockerRun([
    "run",
    "--rm",
    "--network",
    "host",
    "--userns",
    "host",
    "--volume",
    `${node.data}:${node.data}`,
    "--env",
    `ALLOCO_DATA_DIR=${node.data}`,
    "--volume",
    `${node.backups}:${node.backups}`,
    "--env",
    `ALLOCO_BACKUPS_DIR=${node.backups}`,
    "--volume",
    `${node.volumes}:${node.volumes}:ro`,
    "--env",
    `ALLOCO_VOLUMES_DIR=${node.volumes}`,
    "--volume",
    `${path.dirname(socket)}:${SOCKET_MOUNT}:ro`,
    "--env",
    `ALLOCO_DOCKER_SOCKET=${SOCKET_MOUNT}/${path.basename(socket)}`,
    node.image,
    "alloco",
    "recover",
    ...args,
  ]);
});

export const doctorFindsNothing = Effect.fn("Installed.doctorFindsNothing")(function* (
  node: Shape,
) {
  const doctor = yield* recover(node, ["doctor"]);
  assert.strictEqual(doctor.code, 0, doctor.output);
  assert.include(doctor.output, "ok: no problems found");
  assert.include(doctor.output, `${NAME}, restart always`);
});

/** The installation's running gateway container, by id. */
export const gatewayOf = Effect.fn("Installed.gatewayOf")(function* (node: Shape) {
  const listed = yield* Lab.docker([
    "ps",
    "--quiet",
    "--filter",
    `label=${Label.installation}=${node.installation}`,
    "--filter",
    `label=${Label.kind}=gateway`,
  ]);
  const [id] = Arr.filter(Str.split(listed, "\n"), Str.isNonEmpty);
  if (id === undefined) return yield* Effect.die("no gateway container runs");
  return id;
});

/** `name:VERSION` in the loopback registry, named as a release names it: by digest. */
const pushed = Effect.fn("Installed.pushed")(function* (image: string, name: string) {
  const ref = `${REGISTRY_AT}/${name}:${VERSION}`;
  yield* Lab.docker(["tag", image, ref]);
  yield* Lab.docker(["push", "--quiet", ref]);
  const digests = yield* Lab.docker([
    "image",
    "inspect",
    ref,
    "--format",
    "{{range .RepoDigests}}{{println .}}{{end}}",
  ]);
  const digest = Arr.findFirst(
    Str.split(digests, "\n"),
    Str.startsWith(`${REGISTRY_AT}/${name}@sha256:`),
  );
  if (Option.isNone(digest)) return yield* Effect.die(`${ref} has no digest: ${digests}`);
  return digest.value;
});

/** The store's installation id, read beside the node as doctor does; none before its first boot. */
const installationIn = (data: string) =>
  Effect.sync(() => {
    const store = new NodeSqlite.DatabaseSync(`${data}/alloco.db`, { readOnly: true });
    try {
      const row = store.prepare("SELECT id FROM installation WHERE singleton = 1").get();
      const id = row?.["id"];
      return typeof id === "string" ? Option.some(id) : Option.none<string>();
    } finally {
      store.close();
    }
  }).pipe(Effect.orElseSucceed(Option.none<string>));

/** Everything the install made on the engine and the host, gone; the registry too. */
const uninstall = Effect.fn("Installed.uninstall")(function* (data: string) {
  yield* Lab.dockerRun(["rm", "--force", "--volumes", NAME, REGISTRY]);
  const installation = yield* installationIn(data);
  if (Option.isSome(installation)) yield* Lab.teardown(installation.value, []);
});

/** The checkout's gateway image: given by `ALLOCO_LAB_GATEWAY_IMAGE` or built lazily here. */
const gatewayImageOf = Effect.fn("Installed.gatewayImageOf")(function* (checkout: string) {
  const given = yield* Config.option(Config.NonEmptyString("ALLOCO_LAB_GATEWAY_IMAGE"));
  if (Option.isSome(given)) return given.value;
  const path = yield* Path.Path;
  yield* Lab.docker([
    "build",
    "--quiet",
    "--file",
    path.join(checkout, "docker", "gateway.Dockerfile"),
    "--build-arg",
    `ALLOCO_VERSION=${VERSION}`,
    "--tag",
    GATEWAY_TAG,
    checkout,
  ]);
  return GATEWAY_TAG;
});

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const existing = yield* Effect.filter(OUTSIDE_ROOT, (target) => fs.exists(target), {
    concurrency: 1,
  });
  if (existing.length > 0) {
    return yield* Effect.die(
      `refusing to run InstallDrill on a host with existing alloco paths: ${Arr.join(existing, ", ")}`,
    );
  }
  const checkout = path.resolve(import.meta.dirname, "../../../../..");
  const { workerImage } = yield* Lab.settings;
  const gatewayImage = yield* gatewayImageOf(checkout);

  const scratch = yield* Lab.scratch("install-");
  // Traversable like any parent of a root, so another user can reach the gateway's logs.
  yield* fs.chmod(
    scratch,
    FileMode.of({ owner: { r: true, w: true, x: true }, group: { x: true }, other: { x: true } }),
  );
  const root = `${scratch}/root`;
  const data = `${root}/data`;
  yield* Effect.addFinalizer(() => Effect.ignore(uninstall(data)));
  yield* Lab.dockerRun(["rm", "--force", "--volumes", REGISTRY]);
  yield* Lab.docker([
    "run",
    "--detach",
    "--name",
    REGISTRY,
    "--publish",
    `${REGISTRY_AT}:5000`,
    "registry:2",
  ]);
  // The registry listens a moment after its container starts.
  yield* Lab.eventually(
    Effect.flatMap(HttpClient.HttpClient, (http) => http.get(`http://${REGISTRY_AT}/v2/`)),
  );
  const image = yield* pushed(workerImage, "alloco");
  const gateway = yield* pushed(gatewayImage, "alloco-gateway");
  const manifest = path.join(scratch, "manifest.json");
  const manifestJson = yield* Lab.encodeJson({
    version: VERSION,
    images: { alloco: image, gateway },
  });
  yield* fs.writeFileString(manifest, manifestJson);
  // Stamped as the release workflow stamps it: no --image or --manifest, no JSON read on the host.
  const release = path.join(scratch, "install.sh");
  const stamped = yield* Lab.host("bash", [
    path.join(checkout, "install", "stamp.sh"),
    manifest,
    image,
  ]);
  yield* fs.writeFileString(release, `${stamped}\n`);

  const installed = yield* Lab.hostRun("bash", [
    release,
    "--root",
    root,
    "--name",
    NAME,
    "--port",
    String(PORT),
    "--node-addresses",
    "127.0.0.1",
  ]);
  assert.strictEqual(installed.code, 0, installed.output);
  yield* ready;

  const installation = yield* Effect.flatMap(installationIn(data), (found) =>
    Option.match(found, {
      onNone: () => Effect.die("the node's store names no installation"),
      onSome: Effect.succeed,
    }),
  );
  const written = yield* fs.readFileString(`${data}/bootstrap.code`);
  const bootstrapCode = Str.trim(written);
  const password = `lab-${Crypto.randomBase64Url(18)}`;
  const anonymous = yield* v1();
  const { organisationId } = yield* anonymous.auth.bootstrap({
    payload: {
      token: bootstrapCode,
      username: ADMIN.username,
      password,
      organisationName: ADMIN.organisationName,
      budget: ADMIN.budget,
    },
  });
  const cookie = yield* signIn(password);
  const api = yield* v1(cookie);
  yield* api.catalog.createProject({
    params: { orgId: organisationId },
    headers: {},
    payload: { name: PROJECT },
  });
  const backup = yield* api.system.createSystemBackup({ headers: {} });
  return Installation.of({
    root,
    data,
    backups: `${root}/backups`,
    volumes: `${root}/volumes`,
    image,
    words: installed.output,
    installation,
    password,
    bootstrapCode,
    cookie,
    org: organisationId,
    backup: backup.id,
  });
});

export const layer = Layer.effect(Installation, make);
