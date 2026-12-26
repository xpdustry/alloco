/**
 * A node as an operator gets one, for `InstallDrill.containerd.test.ts`: `install.sh` with a
 * release manifest naming this checkout's alloco and gateway images by digest in a loopback
 * registry, the first admin made through `bootstrap.code`, a project and a system backup. Gone with
 * its layer: every container, network and volume of the installation, and its host directories.
 */
import * as BunSqlite from "bun:sqlite";

import { Api, FileMode, type Ids, SESSION_COOKIE } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { SELF } from "@alloco/runtime/engine/containerd/ContainerExtensionCodecs.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { ADMIN } from "@alloco/server/access/TestAccess.ts";
import { PROXY_TOKEN_HEADER } from "@alloco/server/domains/CaddyConfig.ts";
import { scrub } from "@alloco/server/domains/GatewayStatus.ts";
import { type Layout, layoutOf } from "@alloco/server/system/InstallSettings.ts";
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

import { buildCheckoutImage, CHECKOUT_IMAGES, checkoutRoot } from "./CheckoutImages.ts";
import * as Lab from "./Lab.ts";

export const NAME = "alloco-lab-install";
export const PORT = 4188;
/** Not 80 and 443: some GitHub runners have a proxy of their own on port 443. */
const HTTP_PORT = 4189;
const HTTPS_PORT = 4191;
const BASE = `http://127.0.0.1:${PORT}`;
export const LINK = "/usr/local/bin/alloco";
export const PROJECT = "install";
/** Host paths outside the root an install once wrote and must not: refused if any already exists. */
export const OUTSIDE_ROOT = ["/var/log/alloco", "/etc/tmpfiles.d/alloco.conf"];

interface Shape {
  /** `--root`, which `install.sh` made. */
  readonly root: string;
  readonly data: string;
  readonly layout: Layout;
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
  "alloco/labs/Installation",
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

const LOG_TAIL = 8000;
/** Caddy may echo the header that proves its requests to the node, in JSON escaped or not. */
const PROXY_TOKEN = new RegExp(`(${PROXY_TOKEN_HEADER}[\\\\":\\[\\s]+)[\\w-]+`, "giu");

/** The end of the node's and the gateway's logs, and who has the gateway's ports, without secrets. */
const logFailure = Effect.fn("Installed.logFailure")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const { binary, dataDir } = layoutOf(root);
  const secrets = yield* Effect.forEach(
    ["bootstrap.code", "master.key"],
    (file) =>
      fs.readFileString(`${dataDir}/${file}`).pipe(
        Effect.map(Str.trim),
        Effect.orElseSucceed(() => ""),
      ),
    { concurrency: 1 },
  );
  const reports = [
    [binary, "node", "logs", NAME],
    [binary, "node", "logs", "gateway"],
    ["ss", "-Htunap", `sport = :${HTTP_PORT} or sport = :${HTTPS_PORT}`],
  ] as const;
  for (const [command, ...args] of reports) {
    const ran = yield* Lab.hostRun(command, args);
    const output = scrub(ran.output, secrets).replaceAll(PROXY_TOKEN, "$1‹redacted›");
    yield* Effect.logError(Arr.join([command, ...args], " "), output.slice(-LOG_TAIL));
  }
});

/** The node answering ready: containerd may take a while to start it again. */
export const ready = Effect.flatMap(v1(), (api) =>
  Lab.eventually(api.health.ready(), { within: "4 minutes", every: "1 second" }),
).pipe(
  Effect.tapError(() =>
    Effect.flatMap(Lab.hostRun("readlink", [LINK]), ({ output }) =>
      logFailure(Str.trim(output).replace(/\/bin\/alloco$/u, "")),
    ),
  ),
);

/** An alloco command on the host, as the install's closing words print it. */
export const run = (node: Shape, args: ReadonlyArray<string>) =>
  Lab.hostRun(node.layout.binary, args);

const succeeds = Effect.fnUntraced(function* (node: Shape, args: ReadonlyArray<string>) {
  const ran = yield* run(node, args);
  assert.strictEqual(ran.code, 0, ran.output);
});
export const stop = (node: Shape) => succeeds(node, ["node", "stop", NAME]);
export const start = (node: Shape) => succeeds(node, ["node", "start", NAME]);

export const doctorFindsNothing = Effect.fn("Installed.doctorFindsNothing")(function* (
  node: Shape,
) {
  const doctor = yield* run(node, ["recover", "doctor"]);
  assert.strictEqual(doctor.code, 0, doctor.output);
  assert.include(doctor.output, "ok: no problems found");
  assert.include(doctor.output, `${NAME}, restart always`);
});

const containersWith = (filter: string) =>
  Effect.map(Lab.ctr(["containers", "ls", "-q", filter]), (listed) =>
    Arr.filter(Str.split(listed, "\n"), Str.isNonEmpty),
  );

const runningTasks = Effect.map(Lab.ctr(["tasks", "ls"]), (listed) =>
  Arr.flatMap(Str.split(listed, "\n"), (line) => {
    const [id, , state] = Str.split(line, /\s+/u);
    return state === "RUNNING" ? [id] : [];
  }),
);

/** The installation's running gateway container, by id. */
export const gatewayOf = Effect.fn("Installed.gatewayOf")(function* (node: Shape) {
  const gateways = yield* containersWith(
    `labels."${Label.installation}"==${node.installation},labels."${Label.kind}"==gateway`,
  );
  const running = yield* runningTasks;
  const id = gateways.find((each) => running.includes(each));
  if (id === undefined) return yield* Effect.die("no gateway container runs");
  return id;
});

/** The node's own container, by id. */
export const nodeContainer = Effect.gen(function* () {
  const [id] = yield* containersWith(`labels."${SELF}"==${NAME}`);
  if (id === undefined) return yield* Effect.die(`no container is named ${NAME}`);
  return id;
});

export const nodeRuns = Effect.gen(function* () {
  const id = yield* nodeContainer;
  return (yield* runningTasks).includes(id);
});

/** A local image in the lab's registry, named as a release names it: by digest. */
const pushed = Effect.fn("Installed.pushed")(function* (image: string, name: string) {
  const id = yield* Lab.imageId(image);
  const ref = yield* Lab.served(id, `alloco-lab/${name}`);
  return `${ref.slice(0, ref.lastIndexOf(":"))}@${yield* Lab.imageId(ref)}`;
});

/** The store's installation id, read beside the node as doctor does; none before its first boot. */
const installationIn = (data: string) =>
  Effect.sync(() => {
    const store = new BunSqlite.Database(`${data}/alloco.db`, { readonly: true });
    try {
      const row = store
        .prepare<Record<string, unknown>, []>("SELECT id FROM installation WHERE singleton = 1")
        .get();
      const id = row?.["id"];
      return typeof id === "string" ? Option.some(id) : Option.none<string>();
    } finally {
      store.close();
    }
  }).pipe(Effect.orElseSucceed(Option.none<string>));

/** Everything the install made on the engine and the host, gone. */
const uninstall = Effect.fn("Installed.uninstall")(function* (root: string) {
  const { binary, dataDir, stateDir } = layoutOf(root);
  const installation = yield* installationIn(dataDir);
  const cleared = Option.map(installation, (id) => ["clear", "--installation", id]);
  for (const args of [["stop", NAME], ...Option.toArray(cleared), ["remove", NAME]]) {
    const ran = yield* Lab.hostRun(binary, ["node", ...args]);
    if (ran.code !== 0) yield* Effect.logError(`alloco node ${args.join(" ")}`, ran.output);
  }
  const link = yield* Lab.hostRun("readlink", [LINK]);
  if (Str.trim(link.output) === binary) yield* Lab.hostRun("rm", [LINK]);
  yield* Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(stateDir, { recursive: true }));
});

/** The checkout's gateway image: given by `ALLOCO_LAB_GATEWAY_IMAGE` or built lazily here. */
const gatewayImageOf = Effect.fn("Installed.gatewayImageOf")(function* () {
  const image = CHECKOUT_IMAGES.gateway;
  const given = yield* Config.option(Config.NonEmptyString(image.variable));
  if (Option.isSome(given)) return given.value;
  yield* buildCheckoutImage(image).pipe(Effect.orDie);
  return image.tag;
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
  const checkout = yield* checkoutRoot;
  const { workerImage } = yield* Lab.settings;
  const gatewayImage = yield* gatewayImageOf();

  const scratch = yield* Lab.scratch("install-");
  // Traversable like any parent of a root, so another user can reach the gateway's logs.
  yield* fs.chmod(
    scratch,
    FileMode.of({ owner: { r: true, w: true, x: true }, group: { x: true }, other: { x: true } }),
  );
  const root = `${scratch}/root`;
  const data = `${root}/data`;
  const layout = layoutOf(root);
  yield* Effect.addFinalizer(() => Effect.ignore(uninstall(root)));
  const image = yield* pushed(workerImage, "alloco");
  const gateway = yield* pushed(gatewayImage, "alloco-gateway");
  const said = yield* Lab.once({ image: workerImage }, ["alloco", "--version"]);
  const version = /\d+\.\d+\.\d+/u.exec(said)?.[0];
  if (version === undefined) return yield* Effect.die(`${workerImage} has no version: ${said}`);
  const manifest = path.join(scratch, "manifest.json");
  const manifestJson = yield* Lab.encodeJson({
    version,
    images: { alloco: image, gateway },
  });
  yield* fs.writeFileString(manifest, manifestJson);

  const installed = yield* Lab.hostRun("bash", [
    path.join(checkout, "install", "install.sh"),
    "--server",
    "--manifest",
    manifest,
    "--root",
    root,
    "--name",
    NAME,
    "--port",
    String(PORT),
    "--http-port",
    String(HTTP_PORT),
    "--https-port",
    String(HTTPS_PORT),
    "--node-addresses",
    "127.0.0.1",
  ]);
  if (installed.code !== 0) yield* logFailure(root);
  assert.strictEqual(installed.code, 0, installed.output);
  yield* ready;
  const readiness = yield* Effect.flatMap(v1(), (api) => api.health.ready());
  assert.strictEqual(readiness.version, version);

  const installation = yield* Effect.flatMap(installationIn(data), (found) =>
    Option.match(found, {
      onNone: () => Effect.die("the node's store does not have an installation"),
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
    payload: { name: PROJECT },
  });
  const backup = yield* api.system.createSystemBackup();
  return Installation.of({
    root,
    data,
    layout,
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
