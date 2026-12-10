/**
 * Every registry call carries the credentials of the organisation asking: its `registry`
 * integration for the reference's registry, else the node's Docker Hub account for Docker Hub,
 * else none. An image another organisation pulled is never borrowed from the engine's cache.
 */
import { Access, Catalog, Gateway, type Ids, Runtime, System } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { ADMIN } from "#access/TestAccess.ts";
import { as, jsonText } from "#api/TestHttp.ts";
import { Registries } from "#catalog/Registries.ts";
import * as FakeEngine from "#engine/FakeEngine.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestStore from "#store/TestStore.ts";

import { booted, created, type Node, setUp } from "./TestNode.ts";

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const PRIVATE = "registry.example/private:1";
const PUBLIC = "registry.example/public:1";
const HUB = "xpdustry/web:1";

const app = (image: string, name = "web") => ({
  name,
  kind: "app",
  process: { image, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
  start: true,
});

const integrate = Effect.fn("integrate")(function* (
  node: Node,
  org: Ids.OrgId,
  address: string,
  username: string,
) {
  const sent = yield* node.send(`/v1/orgs/${org}/integrations`, {
    method: "POST",
    cookie: node.cookie,
    json: {
      name: `${address} as ${username}`,
      kind: "registry",
      address,
      username,
      credential: "token",
    },
  });
  assert.strictEqual(sent.status, 201);
  return yield* as(Gateway.Integration)(sent.json);
});

/** A second organisation, with a project of its own. */
const otherProject = Effect.fn("otherProject")(function* (node: Node) {
  const org = yield* node
    .send("/v1/orgs", {
      method: "POST",
      cookie: node.cookie,
      json: { name: "other", budget: ADMIN.budget },
    })
    .pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));
  return yield* node
    .send(`/v1/orgs/${org.id}/projects`, {
      method: "POST",
      cookie: node.cookie,
      json: { name: "theirs" },
    })
    .pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
});

/** Creates a unit whose operation must fail, and answers the problem it failed with. */
const refusedCreate = Effect.fn("refusedCreate")(function* (
  node: Node,
  project: Ids.ProjectId,
  image: string,
) {
  const sent = yield* node.send(`/v1/projects/${project}/units`, {
    method: "POST",
    cookie: node.cookie,
    json: app(image, "borrowed"),
  });
  const body = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 201, body);
  const change = yield* as(Catalog.UnitChange)(sent.json);
  const id = yield* Effect.fromNullishOr(change.operationId);
  const ended = yield* (yield* OperationRunner).awaitOperation(id);
  assert.strictEqual(ended.state, "failed");
  const read = yield* node.send(`/v1/operations/${id}`, { cookie: node.cookie });
  const { operation } = yield* as(Runtime.OperationSnapshot)(read.json);
  return operation;
});

const signedInAs = (ref: string) =>
  Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
    Effect.map(control.registryAuths, (calls) =>
      Arr.dedupe(
        Arr.map(
          Arr.filter(calls, (call) => call.ref.startsWith(ref.replace(/:[^:/]*$/u, ""))),
          (call) => call.username,
        ),
      ),
    ),
  );

layer(TestStore.platform, { buildPerTest: true })("app/Registry credentials", (it) => {
  it.effect(
    "pulls a private image with its organisation's credentials, and lends it to no one",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const control = yield* FakeEngine.FakeEngineControl;
          yield* control.requireAuth("registry.example/private", "alice");
          const digest = yield* control.publish(PRIVATE);
          const pinned = `registry.example/private@${digest}`;
          yield* integrate(node, node.org, "registry.example", "alice");

          const unit = yield* created(node, app(PRIVATE));
          assert.strictEqual(unit.config?.process?.imageDigest, pinned);
          const signers = yield* signedInAs(PRIVATE);
          assert.deepStrictEqual(signers, ["alice"]);

          // The engine now holds the image; another organisation still cannot name it.
          const theirs = yield* otherProject(node);
          const byTag = yield* refusedCreate(node, theirs.id, PRIVATE);
          assert.include(byTag.problem, { code: "image_unresolved" });
          const byDigest = yield* refusedCreate(node, theirs.id, pinned);
          assert.include(byDigest.problem, { code: "image_unresolved" });
          assert.include(byDigest.error, "registry integration");
        }),
      ),
  );

  it.effect("never takes an image id, which no registry vouches for", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        const id = "a".repeat(64);
        yield* control.addImage(`registry.example/private@sha256:${id}`, { id: `sha256:${id}` });
        const sent = yield* node.send(`/v1/projects/${node.project.id}/units`, {
          method: "POST",
          cookie: node.cookie,
          json: app(`sha256:${id}`, "borrowed"),
        });
        assert.strictEqual(sent.status, 400);
      }),
    ),
  );

  it.effect("signs in to Docker Hub with the node's account unless the organisation has one", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.publish(HUB);
        yield* control.publish(PUBLIC);

        const saved = yield* node.send("/v1/system/registry/docker-hub", {
          method: "PUT",
          cookie: node.cookie,
          json: { revision: 1, username: "node-bot", credential: "hub-token" },
        });
        assert.strictEqual(saved.status, 200);
        const account = yield* as(System.DockerHubCredential)(saved.json);
        assert.deepStrictEqual(account, { username: "node-bot", hasCredential: true, revision: 2 });
        const text = yield* jsonText(saved.json);
        assert.notInclude(text, "hub-token");

        yield* created(node, app(HUB, "hub"));
        const byNode = yield* signedInAs(HUB);
        assert.deepStrictEqual(byNode, ["node-bot"]);
        yield* created(node, app(PUBLIC, "public"));
        const anonymous = yield* signedInAs(PUBLIC);
        assert.deepStrictEqual(anonymous, [null]);

        yield* integrate(node, node.org, "index.docker.io", "org-bot");
        yield* control.publish(HUB);
        yield* created(node, app(HUB, "hub-again"));
        const byOrg = yield* signedInAs(HUB);
        assert.deepStrictEqual(byOrg, ["node-bot", "org-bot"]);

        const cleared = yield* node.send("/v1/system/registry/docker-hub", {
          method: "PUT",
          cookie: node.cookie,
          json: { revision: 2, username: null },
        });
        const none = yield* as(System.DockerHubCredential)(cleared.json);
        assert.deepStrictEqual(none, {
          username: null,
          hasCredential: false,
          revision: 3,
        });
      }),
    ),
  );

  it.effect("sends Docker Hub short names the node's account as the daemon decodes it", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        const saved = yield* node.send("/v1/system/registry/docker-hub", {
          method: "PUT",
          cookie: node.cookie,
          json: { revision: 1, username: "node-bot", credential: "hub-token" },
        });
        assert.strictEqual(saved.status, 200);
        // Docker reads `Internal/web` as a registry host named Internal, never a Docker Hub org.
        const cases: ReadonlyArray<readonly [string, string, string | null]> = [
          ["nginx:1.27", "nginx:1.27", "docker.io"],
          ["library/redis:7", "redis:7", "docker.io"],
          ["index.docker.io/xpdustry/web:2", "xpdustry/web:2", "docker.io"],
          ["Internal/web:1", "Internal/web:1", null],
        ];
        for (const [index, [image, sent, registry]] of cases.entries()) {
          yield* control.publish(sent);
          yield* created(node, app(image, `hub-${index}`));
          const calls = yield* control.registryAuths;
          const resolve = calls.find(
            (call) => call.operation === "resolve image" && call.ref === sent,
          );
          assert.isDefined(resolve, image);
          if (registry === null) {
            assert.isNull(resolve?.header, image);
            continue;
          }
          const header = resolve?.header ?? "";
          // Go's padded `base64.URLEncoding`, as moby decodes `X-Registry-Auth`.
          assert.match(header, /^(?:[A-Za-z0-9_-]{4})*(?:[A-Za-z0-9_-]{2}==|[A-Za-z0-9_-]{3}=)?$/u);
          const decoded = Buffer.from(header.replaceAll("-", "+").replaceAll("_", "/"), "base64");
          const auth = yield* decodeJson(decoded.toString("utf8"));
          assert.deepStrictEqual(
            auth,
            { password: "hub-token", serveraddress: registry, username: "node-bot" },
            image,
          );
        }
      }),
    ),
  );

  it.effect(
    "hands a build every registry account its organisation has, and the node's Docker Hub",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const registries = yield* Registries;
          const signers = (project: Ids.ProjectId) =>
            Effect.map(registries.authsFor(project), (auths) =>
              Object.fromEntries(
                Object.entries(auths).map(([host, auth]) => [
                  host,
                  `${auth.username}:${Redacted.value(auth.password)}`,
                ]),
              ),
            );
          const none = yield* signers(node.project.id);
          assert.deepStrictEqual(none, {});

          const saved = yield* node.send("/v1/system/registry/docker-hub", {
            method: "PUT",
            cookie: node.cookie,
            json: { revision: 1, username: "node-bot", credential: "hub-token" },
          });
          assert.strictEqual(saved.status, 200);
          yield* integrate(node, node.org, "registry.example", "alice");
          const theirs = yield* otherProject(node);
          const ours = yield* signers(node.project.id);
          assert.deepStrictEqual(ours, {
            "docker.io": "node-bot:hub-token",
            "registry.example": "alice:token",
          });
          const theirSigners = yield* signers(theirs.id);
          assert.deepStrictEqual(theirSigners, { "docker.io": "node-bot:hub-token" });

          // The organisation's own Docker Hub account wins over the node's.
          yield* integrate(node, node.org, "index.docker.io", "org-bot");
          const orgFirst = yield* signers(node.project.id);
          assert.deepStrictEqual(orgFirst, {
            "docker.io": "org-bot:token",
            "registry.example": "alice:token",
          });
        }),
      ),
  );

  it.effect("holds one registry integration per registry and organisation", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const first = yield* integrate(node, node.org, "https://GHCR.io/", "alice");
        assert.strictEqual(first.address, "ghcr.io");
        assert.strictEqual(first.username, "alice");
        const again = yield* node.send(`/v1/orgs/${node.org}/integrations`, {
          method: "POST",
          cookie: node.cookie,
          json: {
            name: "again",
            kind: "registry",
            address: "ghcr.io",
            username: "bob",
            credential: "t",
          },
        });
        assert.strictEqual(again.status, 409);
        const nameless = yield* node.send(`/v1/orgs/${node.org}/integrations`, {
          method: "POST",
          cookie: node.cookie,
          json: { name: "nameless", kind: "registry", address: "quay.io", credential: "t" },
        });
        assert.strictEqual(nameless.status, 422);
      }),
    ),
  );
});
