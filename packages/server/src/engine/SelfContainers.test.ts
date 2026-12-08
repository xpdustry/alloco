import * as NodeHttp from "node:http";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { ImageId, SelfContainers, type SelfSpec } from "./SelfContainers.ts";
import * as SelfContainersLayer from "./SelfContainers.ts";

/** What the scripted engine answers a request with: status and body. */
type Answer = (method: string, url: string) => readonly [number, string];

const makesContainers: Answer = () => [201, '{"Id":"c1","Warnings":[]}'];

/** An engine on a unix socket answering as `answer` says, keeping each request body. */
const engineAnswering = Effect.fn("engineAnswering")(function* (answer: Answer) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-self-" });
  const socketPath = `${directory}/docker.sock`;
  const bodies: Array<string> = [];
  const server = NodeHttp.createServer((request, response) => {
    const parts: Array<Buffer> = [];
    request.on("data", (part: Buffer) => parts.push(part));
    request.on("end", () => {
      bodies.push(Buffer.concat(parts).toString("utf8"));
      const [status, body] = answer(request.method ?? "GET", request.url ?? "/");
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(body);
    });
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(socketPath, () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  );
  const containers = yield* Effect.map(
    Layer.build(SelfContainersLayer.layer({ socketPath })),
    Context.get(SelfContainers),
  );
  return { containers, bodies };
});

const decodeHostConfigs = Schema.decodeUnknownEffect(
  Schema.Array(Schema.fromJsonString(Schema.Struct({ HostConfig: Schema.Unknown }))),
);

const SPEC: SelfSpec = {
  name: "alloco",
  image: ImageId.make(`sha256:${"a".repeat(64)}`),
  env: { ALLOCO_DATA_DIR: "/data" },
  binds: ["/srv/alloco/data:/data"],
  networkMode: "host",
  labels: {},
  restartPolicy: "no",
};

/** What Node Health's logging check promises of alloco's own containers. */
const LOG = { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } };

describe("SelfContainers", () => {
  it.effect(
    "adds the capabilities and userns mode a node is launched with, and caps its logs",
    () =>
      Effect.gen(function* () {
        const { containers, bodies } = yield* engineAnswering(makesContainers);
        yield* containers.create({
          ...SPEC,
          binds: ["/run/alloco:/run/alloco"],
          mounts: [
            { source: "/srv/alloco/data", target: "/data", readOnly: false },
            { source: "/srv/alloco/backups", target: "/srv/alloco/backups", readOnly: true },
          ],
          usernsMode: "host",
          capAdd: ["SYS_ADMIN"],
        });
        yield* containers.create({ ...SPEC, mounts: [] });
        const created = yield* decodeHostConfigs(bodies);
        assert.deepStrictEqual(
          created.map((body) => body.HostConfig),
          [
            {
              Binds: ["/run/alloco:/run/alloco"],
              Mounts: [
                {
                  Type: "bind",
                  Source: "/srv/alloco/data",
                  Target: "/data",
                  ReadOnly: false,
                  BindOptions: { CreateMountpoint: false },
                },
                {
                  Type: "bind",
                  Source: "/srv/alloco/backups",
                  Target: "/srv/alloco/backups",
                  ReadOnly: true,
                  BindOptions: { CreateMountpoint: false },
                },
              ],
              NetworkMode: "host",
              UsernsMode: "host",
              RestartPolicy: { Name: "no" },
              CapAdd: ["SYS_ADMIN"],
              LogConfig: LOG,
            },
            {
              Binds: ["/srv/alloco/data:/data"],
              NetworkMode: "host",
              RestartPolicy: { Name: "no" },
              LogConfig: LOG,
            },
          ],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("asks an engine too old for the pinned API what it is, unversioned", () =>
    Effect.gen(function* () {
      const { containers } = yield* engineAnswering((_method, url) =>
        url === "/version"
          ? [200, '{"Version":"27.5.1","ApiVersion":"1.47","MinAPIVersion":"1.24"}']
          : [
              400,
              '{"message":"client version 1.54 is too new. Maximum supported API version is 1.47"}',
            ],
      );
      const version = yield* containers.version;
      assert.deepStrictEqual(version, { version: "27.5.1", apiVersion: "1.47" });
      assert.isFalse(SelfContainersLayer.apiAtLeast(version.apiVersion));
      assert.isTrue(SelfContainersLayer.apiAtLeast("1.54"));
      assert.isTrue(SelfContainersLayer.apiAtLeast("1.100"));
      assert.isTrue(SelfContainersLayer.apiAtLeast("2.0"));
      const info = yield* Effect.flip(containers.info);
      assert.strictEqual(info._tag, "EngineBadRequest");
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("reads the engine's info, a container's env and image, and an image's labels", () =>
    Effect.gen(function* () {
      const { containers } = yield* engineAnswering((_method, url) => {
        if (url === "/v1.54/info") {
          return [
            200,
            '{"CgroupVersion":"2","SecurityOptions":["name=seccomp,profile=builtin","name=userns"],"DockerRootDir":"/var/lib/docker/1.1"}',
          ];
        }
        if (url === "/v1.54/containers/alloco/json") {
          return [
            200,
            `{"Id": "c1", "Name": "/alloco", "Image": "sha256:${"a".repeat(64)}",
              "Config": {"Image": "registry.example/alloco:1",
                "Env": ["ALLOCO_PORT=4181", "ALLOCO_ORIGINS=https://a=b", "BARE"],
                "Labels": {"org.opencontainers.image.title": "alloco"}},
              "State": {"Running": true, "Restarting": true}, "RestartCount": 3,
              "HostConfig": {"RestartPolicy": {"Name": "always"}, "Binds": ["/run/alloco:/run/alloco"],
                "Mounts": [{"Type": "bind", "Source": "/srv/alloco/data", "Target": "/data"},
                  {"Type": "volume", "Source": "cache", "Target": "/cache"},
                  {"Type": "bind", "Source": "/srv/b", "Target": "/srv/b", "ReadOnly": true}]}}`,
          ];
        }
        return [
          200,
          `{"Id": "sha256:${"a".repeat(64)}", "RepoDigests": null,
            "Config": {"Labels": {"org.opencontainers.image.version": "0.1.0"}}}`,
        ];
      });
      const info = yield* containers.info;
      assert.deepStrictEqual(info, {
        cgroupVersion: "2",
        securityOptions: ["name=seccomp,profile=builtin", "name=userns"],
        rootDir: "/var/lib/docker/1.1",
      });
      const node = yield* containers.inspect("alloco");
      assert.isTrue(Option.isSome(node));
      if (Option.isSome(node)) {
        assert.strictEqual(node.value.imageId, `sha256:${"a".repeat(64)}`);
        assert.strictEqual(node.value.image, "registry.example/alloco:1");
        assert.strictEqual(node.value.restartCount, 3);
        assert.isTrue(node.value.restarting);
        assert.deepStrictEqual(node.value.binds, ["/run/alloco:/run/alloco"]);
        assert.deepStrictEqual(node.value.mounts, [
          { source: "/srv/alloco/data", target: "/data", readOnly: false },
          { source: "/srv/b", target: "/srv/b", readOnly: true },
        ]);
        assert.deepStrictEqual(node.value.env, {
          ALLOCO_PORT: "4181",
          ALLOCO_ORIGINS: "https://a=b",
          BARE: "",
        });
      }
      const image = yield* containers.inspectImage("registry.example/alloco:1");
      assert.deepStrictEqual(Option.getOrUndefined(image)?.labels, {
        "org.opencontainers.image.version": "0.1.0",
      });
      assert.deepStrictEqual(Option.getOrUndefined(image)?.repoDigests, []);
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("pulls to the end of the stream, failing on a refusal said in it", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const { containers } = yield* engineAnswering((method, url) => {
        asked.push(`${method} ${url}`);
        return url.includes("missing")
          ? [
              200,
              '{"status":"Pulling"}\n{"errorDetail":{"message":"manifest unknown"},"error":"manifest unknown"}\n',
            ]
          : [200, '{"status":"Pulling"}\n{"status":"Digest: sha256:aa"}\n'];
      });
      yield* containers.pullImage("registry.example/alloco:1");
      const refused = yield* Effect.flip(containers.pullImage("registry.example/missing:1"));
      assert.strictEqual(refused._tag, "EngineError");
      assert.include(refused.message, "manifest unknown");
      assert.deepStrictEqual(asked, [
        "POST /v1.54/images/create?fromImage=registry.example%2Falloco%3A1",
        "POST /v1.54/images/create?fromImage=registry.example%2Fmissing%3A1",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("pulls a reference without a tag or digest as `latest`, never every tag", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const { containers } = yield* engineAnswering((_method, url) => {
        asked.push(new URL(url, "http://docker").searchParams.get("fromImage") ?? "");
        return [200, '{"status":"Digest: sha256:aa"}\n'];
      });
      const digest = `sha256:${"a".repeat(64)}`;
      const pulls = {
        "moby/buildkit": "moby/buildkit:latest",
        "localhost:5000/org/img": "localhost:5000/org/img:latest",
        "localhost:5000/org/img:v1": "localhost:5000/org/img:v1",
        "ghcr.io/xpdustry/alloco:0.1.0": "ghcr.io/xpdustry/alloco:0.1.0",
        [`ghcr.io/xpdustry/alloco@${digest}`]: `ghcr.io/xpdustry/alloco@${digest}`,
        [`ghcr.io/xpdustry/alloco:0.1.0@${digest}`]: `ghcr.io/xpdustry/alloco:0.1.0@${digest}`,
      };
      for (const ref of Object.keys(pulls)) yield* containers.pullImage(ref);
      assert.deepStrictEqual(asked, Object.values(pulls));
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("times out a pull whose progress stream stalls after headers", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-self-stall-" });
      const socketPath = `${directory}/docker.sock`;
      const server = NodeHttp.createServer((_request, response) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.write('{"status":"Pulling"}\n');
      });
      yield* Effect.acquireRelease(
        Effect.callback<void>((resume) => {
          server.listen(socketPath, () => resume(Effect.void));
        }),
        () =>
          Effect.callback<void>((resume) => {
            server.closeAllConnections();
            server.close(() => resume(Effect.void));
          }),
      );
      const containers = yield* Effect.map(
        Layer.build(SelfContainersLayer.layer({ socketPath })),
        Context.get(SelfContainers),
      );
      const fiber = yield* Effect.forkChild(
        Effect.flip(containers.pullImage("registry.example/stalled:1")),
      );
      yield* TestClock.adjust("6 minutes");
      const error = yield* Fiber.join(fiber);
      assert.strictEqual(error._tag, "EngineOffline");
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );
});
