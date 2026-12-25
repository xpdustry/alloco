/**
 * WordPress and Nextcloud from their official images. Both declare a `VOLUME` on `/var/www/html`
 * and unpack themselves there on their first start: that lands on the container's own filesystem,
 * under its quota, with the volumes the server mounts below it.
 */
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import * as TestNode from "#TestNode.ts";

import * as Lab from "./Lab.ts";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const MARIADB = "mariadb:11.8";
const WORDPRESS = "wordpress:6.8-apache";
const NEXTCLOUD = "nextcloud:31-apache";
const PORT = 18_090;
const SITE = `http://127.0.0.1:${PORT}`;
/** What Apache's images need to set up their files as root and drop to `www-data`. */
const APACHE = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID", "NET_BIND_SERVICE"];

class NotYet extends Schema.TaggedError<NotYet>()("NotYet", { detail: Schema.String }) {}

const curl = (args: ReadonlyArray<string>) =>
  Lab.hostRun("curl", ["--silent", "--show-error", "--max-time", "60", ...args]);

/** Waits until the page answers with `wanted` in it. */
const shows = (path: string, wanted: string, args: ReadonlyArray<string> = []) =>
  Lab.eventually(
    curl([...args, `${SITE}${path}`]).pipe(
      Effect.filterOrElse(
        ({ code, output }) => code === 0 && output.includes(wanted),
        ({ output }) => NotYet.make({ detail: `${path}: ${output.slice(0, 500)}` }),
      ),
    ),
    { within: "4 minutes", every: "1 second" },
  );

type Scene = Effect.Success<ReturnType<typeof TestNode.signedIn>>;

interface App {
  readonly name: string;
  readonly image: string;
  readonly user: { readonly uid: number; readonly gid: number };
  readonly capAdd?: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly volumes: Readonly<Record<string, string>>;
  /** Directories the image expects below `/run`, which is empty and in memory. */
  readonly tmpfs?: ReadonlyArray<string>;
  readonly published?: boolean;
}

const app = (
  scene: Scene,
  { name, image, user, capAdd, env, volumes, tmpfs = [], published }: App,
) =>
  TestNode.created(scene, {
    name,
    kind: "app",
    process: {
      image,
      user,
      stopGraceSeconds: 20,
      ...(capAdd === undefined ? {} : { capAdd }),
      tmpfs: Arr.map(tmpfs, (path) => ({ path, sizeMiB: 16 })),
    },
    limits: { cpuMillis: 2000, memoryMiB: 1024, pidsLimit: 512 },
    variables: Arr.map(Object.entries(env), ([key, value]) => ({ key, kind: "value", value })),
    mounts: Arr.map(Object.entries(volumes), ([volume, target]) => ({
      create: { name: `${name}-${volume}`, capBytes: GiB },
      target,
    })),
    ...(published === true
      ? { ports: [{ containerPort: 80, protocol: "tcp", hostPort: PORT }] }
      : {}),
    start: true,
  });

const signedIn = Effect.fn("signedIn")(function* (name: string) {
  const scene = yield* TestNode.signedIn(name);
  const sent = yield* scene.send(`/v1/orgs/${scene.org}/port-ranges`, {
    method: "POST",
    cookie: scene.cookie,
    json: { fromPort: PORT, toPort: PORT },
  });
  assert.strictEqual(sent.status, 201);
  return scene;
});

/** The engine keeps the volumes the servers asked for, and none for an image's `VOLUME`. */
const onlyVolumes = Effect.fn("onlyVolumes")(function* (count: number) {
  const engine = yield* Engine;
  const volumes = yield* engine.listVolumes({ [Label.kind]: "volume" });
  assert.lengthOf(volumes, count);
});

/**
 * Fills the container's own filesystem until its quota stops it. It allocates blocks instead of
 * writing them: the lab's filesystem is on a loop device, whose writeback counts against the
 * container's memory.
 */
const quotaHolds = Effect.fn("quotaHolds")(function* (container: string, volumeFile: string) {
  const full = yield* Lab.exec(container, [
    "sh",
    "-c",
    `mkdir /var/www/html/fill; for n in $(seq 48); do fallocate -l 128M /var/www/html/fill/$n 2>&1 || break; done; echo "filled $(du -sm /var/www/html/fill | cut -f1)"; echo kept > ${volumeFile} && echo "volume writes"`,
  ]);
  yield* Lab.exec(container, ["rm", "-r", "/var/www/html/fill"]);
  assert.match(full, /No space left on device|Disk quota exceeded/u);
  const filled = Number(/filled (?<bytes>\d+)/u.exec(full)?.groups?.["bytes"]);
  assert.isBelow(filled, 4096);
  assert.isAbove(filled, 2048);
  assert.include(full, "volume writes", "the volume beside it has its own quota");
});

layer(Lab.platform, { excludeTestServices: true })("Lab: real workloads", (it) => {
  it.effect("WordPress runs from its image beside MariaDB, and keeps its uploads and posts", () =>
    Lab.live(() =>
      Effect.gen(function* () {
        const scene = yield* signedIn("wordpress");
        yield* app(scene, {
          name: "db",
          image: MARIADB,
          user: { uid: 999, gid: 999 },
          env: {
            MARIADB_DATABASE: "wordpress",
            MARIADB_USER: "wordpress",
            MARIADB_PASSWORD: "lab-database",
            MARIADB_RANDOM_ROOT_PASSWORD: "1",
          },
          volumes: { data: "/var/lib/mysql" },
          tmpfs: ["/run/mysqld"],
        });
        const site = yield* app(scene, {
          name: "site",
          image: WORDPRESS,
          user: { uid: 0, gid: 0 },
          capAdd: APACHE,
          env: {
            WORDPRESS_DB_HOST: "db",
            WORDPRESS_DB_USER: "wordpress",
            WORDPRESS_DB_PASSWORD: "lab-database",
            WORDPRESS_DB_NAME: "wordpress",
          },
          volumes: { uploads: "/var/www/html/wp-content/uploads" },
          published: true,
        });
        yield* shows("/wp-admin/install.php?step=1", "Site Title");
        const fields = {
          weblog_title: "Alloco lab",
          user_name: "admin",
          admin_password: "lab-Admin-1!x",
          admin_password2: "lab-Admin-1!x",
          pw_weak: "1",
          admin_email: "admin@example.com",
          blog_public: "0",
        };
        const installed = yield* curl([
          ...Arr.flatMap(Object.entries(fields), ([key, value]) => [
            "--data-urlencode",
            `${key}=${value}`,
          ]),
          `${SITE}/wp-admin/install.php?step=2`,
        ]);
        assert.include(installed.output, "WordPress has been installed");
        yield* shows("/", "<title>Alloco lab</title>");

        const container = yield* Lab.serverOf(site.id);
        yield* onlyVolumes(2);
        // A new volume belongs to the user the container starts as, and Apache's workers are another.
        yield* Lab.exec(container, ["chown", "www-data:", "/var/www/html/wp-content/uploads"]);
        yield* quotaHolds(container, "/var/www/html/wp-content/uploads/kept.txt");
        yield* shows("/wp-content/uploads/kept.txt", "kept");

        yield* TestNode.edited(scene, site.id, {
          process: { tmpfs: [{ path: "/var/www/scratch", sizeMiB: 16 }] },
        });
        yield* TestNode.powered(scene, site.id, "restart");
        const again = yield* Lab.serverOf(site.id);
        assert.notStrictEqual(again, container, "a new container, with a new filesystem");
        yield* shows("/", "<title>Alloco lab</title>");
        yield* shows("/wp-content/uploads/kept.txt", "kept");
        yield* Lab.noLockOrderViolations;
      }),
    ),
  );

  it.effect("Nextcloud installs itself, stores a file over WebDAV, and survives a crash", () =>
    Lab.live(() =>
      Effect.gen(function* () {
        const scene = yield* signedIn("nextcloud");
        const cloud = yield* app(scene, {
          name: "cloud",
          image: NEXTCLOUD,
          user: { uid: 0, gid: 0 },
          capAdd: APACHE,
          env: {
            SQLITE_DATABASE: "nextcloud",
            NEXTCLOUD_ADMIN_USER: "admin",
            NEXTCLOUD_ADMIN_PASSWORD: "lab-Admin-1!x",
            NEXTCLOUD_TRUSTED_DOMAINS: "127.0.0.1",
          },
          volumes: { data: "/var/www/html/data", config: "/var/www/html/config" },
          published: true,
        });
        yield* shows("/status.php", '"installed":true');
        const admin = ["--user", "admin:lab-Admin-1!x"];
        const file = "/remote.php/dav/files/admin/hello.txt";
        const stored = yield* curl([
          ...admin,
          "--request",
          "PUT",
          "--data",
          "hello from the lab",
          "--write-out",
          "%{http_code}",
          `${SITE}${file}`,
        ]);
        assert.strictEqual(Str.trim(stored.output), "201");
        yield* shows(file, "hello from the lab", admin);

        const container = yield* Lab.serverOf(cloud.id);
        yield* onlyVolumes(2);
        yield* quotaHolds(container, "/var/www/html/data/kept.txt");
        yield* Lab.exec(container, ["touch", "/var/www/html/own-filesystem"]);

        yield* Lab.kill(container);
        yield* shows(file, "hello from the lab", admin);
        const again = yield* Lab.serverOf(cloud.id);
        assert.strictEqual(again, container, "a crash restarts the container it had");
        yield* Lab.exec(again, ["test", "-e", "/var/www/html/own-filesystem"]);
        yield* Lab.noLockOrderViolations;
      }),
    ),
  );
});
