import { Ids } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Order from "effect/Order";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";

import { Organisations } from "#access/Organisations.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { refusal, select } from "#access/TestAccess.ts";
import { EventBus } from "#events/EventBus.ts";
import { CaddySync } from "#gateway/CaddySync.ts";
import * as FakeCloudflareDns from "#gateway/FakeCloudflareDns.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import { DnsRecords } from "./DnsRecords.ts";
import { Domains } from "./Domains.ts";
import { Integrations } from "./Integrations.ts";
import { Projects } from "./Projects.ts";
import * as TestCatalog from "./TestCatalog.ts";
import { Units } from "./Units.ts";

const TOKEN = "cf-token-0123456789abcdef";
const OTHER_TOKEN = "cf-token-fedcba9876543210";
const { NODE_IP } = TestCatalog;

interface Scene extends TestCatalog.World {
  readonly records: Map<string, ReadonlyArray<string>>;
  readonly txt: TestCatalog.TxtRecords;
}

const onNode = Effect.fn("DnsRecordsTest.onNode")(function* <A, E, R>(
  test: (scene: Scene) => Effect.Effect<A, E, R>,
  cloudflare: FakeCloudflareDns.FakeCloudflareDnsOptions = {},
) {
  const directory = yield* TestStore.dataDir;
  const dns = { records: new Map<string, ReadonlyArray<string>>(), txt: new Map() };
  const stack = TestCatalog.gateway({
    adminSocket: "/run/alloco/gateway/admin.sock",
    panelPort: 4100,
    ...dns,
  }).pipe(Layer.provideMerge(TestCatalog.zone(directory, {}, cloudflare)));
  return yield* Effect.flatMap(TestAccess.bootstrapped, (world) => test({ ...world, ...dns })).pipe(
    TestStore.boot(stack),
  );
});

const cloudflare = (scene: Scene, name = "Cloudflare", token = TOKEN) =>
  Effect.flatMap(Integrations, (integrations) =>
    integrations.create(scene.admin, scene.org, {
      name,
      kind: "cloudflare",
      address: "example.com",
      credential: Redacted.make(token),
    }),
  );

const project = (scene: Scene, name: string) =>
  Effect.flatMap(Projects, (projects) =>
    projects.create(scene.admin, scene.org, { name: `${name}-project` }),
  );

/** A unit with one HTTP port. */
const webUnit = Effect.fn("DnsRecordsTest.webUnit")(function* (scene: Scene) {
  const units = yield* Units;
  const { id } = yield* project(scene, "web");
  const unit = yield* units.create(scene.admin, id, { name: "web", kind: "app" });
  const port = yield* units.addPort(scene.admin, unit.id, {
    containerPort: 8080,
    protocol: "tcp",
    http: true,
  });
  return { unit, port };
});

/** A game unit whose TCP port is published on host port 30000; `web` adds an HTTP port. */
const gameUnit = Effect.fn("DnsRecordsTest.gameUnit")(function* (
  scene: Scene,
  web: boolean = false,
) {
  const units = yield* Units;
  yield* (yield* Organisations).addPortRange(scene.admin, scene.org, {
    fromPort: 30_000,
    toPort: 30_100,
  });
  const { id } = yield* project(scene, "game");
  const unit = yield* units.create(scene.admin, id, { name: "lobby", kind: "app" });
  const port = yield* units.addPort(scene.admin, unit.id, {
    containerPort: 25_565,
    protocol: "tcp",
    hostPort: 30_000,
  });
  const http = web
    ? yield* units.addPort(scene.admin, unit.id, {
        containerPort: 8080,
        protocol: "tcp",
        http: true,
      })
    : null;
  return { unit, port, http };
});

/** Claims `hostname` as a `direct` domain on the game unit's published port. */
const direct = (
  scene: Scene,
  game: { readonly unit: { readonly id: Ids.UnitId }; readonly port: { readonly id: Ids.PortId } },
  hostname: string,
  integration: Ids.IntegrationId,
) =>
  Effect.flatMap(Domains, (domains) =>
    Effect.map(
      domains.claim(scene.admin, game.unit.id, {
        portId: game.port.id,
        hostname,
        dnsIntegrationId: integration,
      }),
      ({ domain }) => domain,
    ),
  );

const listOf = (scene: Scene, unit: Ids.UnitId) =>
  Effect.flatMap(Domains, (domains) =>
    Effect.map(domains.list(scene.admin, unit), ({ value }) => value),
  );

const reconcile = Effect.flatMap(DnsRecords, (records) => records.reconcile);

const control = FakeCloudflareDns.FakeCloudflareDnsControl;

/** Cloudflare's records as `TYPE name content` lines. */
const zone = Effect.flatMap(control, (fake) =>
  Effect.map(fake.records, (records) =>
    Arr.map(records, (record) => ({
      line: `${record.type} ${record.name} ${record.content}${record.proxied ? " proxied" : ""}`,
      id: record.id,
      comment: record.comment,
    })),
  ),
);

const lines = Effect.map(zone, (records) =>
  Arr.sort(
    Arr.map(records, (record) => record.line),
    Order.String,
  ),
);

const tracked = select`SELECT id, record_id FROM dns_record ORDER BY id`;

/** The ids of committed events about `id`, by type, since `live` subscribed. */
const announced = (
  live: Effect.Success<ReturnType<EventBus["Service"]["subscribe"]>>,
  id: string,
) =>
  Effect.map(Queue.takeAll(live), (signals) =>
    Arr.filterMap(signals, (signal) =>
      signal._tag === "event" && signal.event.resourceId === id
        ? Result.succeed(
            signal.event.type === "resource.changed"
              ? `resource.changed ${signal.event.data.kind}`
              : signal.event.type,
          )
        : Result.failVoid,
    ),
  );

const expectLines = (expected: ReadonlyArray<string>) =>
  Effect.map(lines, (found) => assert.deepStrictEqual(found, expected));

const expectUntracked = Effect.map(tracked, (rows) => assert.deepStrictEqual(rows, []));

layer(TestStore.platform, { buildPerTest: true })("catalog DNS records", (it) => {
  describe("catalog/Integrations", () => {
    it.effect("checks a Cloudflare token reads its zone before saving it", () =>
      onNode(
        (scene) =>
          Effect.gen(function* () {
            const integrations = yield* Integrations;
            const refused = yield* Effect.flip(
              integrations.create(scene.admin, scene.org, {
                name: "Wrong",
                kind: "cloudflare",
                address: "example.com",
                credential: Redacted.make("someone-elses-token"),
              }),
            );
            assert.strictEqual(refused._tag, "Invalid");
            assert.include(refused.message, "needs Zone:Read and DNS:Edit on example.com");
            const saved = yield* cloudflare(scene);
            const moved = yield* refusal(
              integrations.update(scene.admin, scene.org, saved.id, {
                revision: saved.revision,
                address: "example.org",
              }),
            );
            assert.strictEqual(moved, "Invalid", "the token cannot read the new zone");
            const rotated = yield* refusal(
              integrations.update(scene.admin, scene.org, saved.id, {
                revision: saved.revision,
                credential: Redacted.make("revoked-token"),
              }),
            );
            assert.strictEqual(rotated, "Invalid");
          }),
        { zones: [{ name: "example.com", tokens: [TOKEN] }] },
      ),
    );
  });

  describe("catalog/DnsRecords", () => {
    it.effect("keeps a provisioned domain's records by the ids it stored, until released", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const integrations = yield* Integrations;
          const fake = yield* control;
          const integration = yield* cloudflare(scene);
          const web = yield* webUnit(scene);
          const { domain } = yield* domains.claim(scene.admin, web.unit.id, {
            portId: web.port.id,
            hostname: "www.example.com",
            dnsIntegrationId: integration.id,
            provisionDns: true,
            proxied: true,
          });
          assert.deepStrictEqual(domain.dns, { state: "pending", detail: null });
          yield* reconcile;
          yield* expectLines([
            `A www.example.com ${NODE_IP} proxied`,
            `TXT _alloco-verify.www.example.com "${TestCatalog.asHttp(domain).verification.value}"`,
          ]);
          const rows = yield* tracked;
          const created = yield* zone;
          assert.deepStrictEqual(
            Arr.sort(
              Arr.map(created, (record) => String(record.comment)),
              Order.String,
            ),
            Arr.sort(
              Arr.map(rows, ([row]) => `alloco ${String(row)}`),
              Order.String,
            ),
            "every record names the row that tracks it",
          );
          const listedDomains = yield* domains.list(scene.admin, web.unit.id);
          const [listed] = listedDomains.value;
          assert.deepStrictEqual(listed?.dns, { state: "synced", detail: null });

          yield* domains.update(scene.admin, web.unit.id, domain.id, { proxied: false });
          yield* reconcile;
          const afterUpdate = yield* zone;
          const address = afterUpdate.find((record) => record.line.startsWith("A "));
          assert.strictEqual(address?.line, `A www.example.com ${NODE_IP}`);
          assert.strictEqual(
            address?.id,
            created.find((record) => record.line.startsWith("A "))?.id,
            "updated in place",
          );

          yield* fake.drop(address?.id ?? "");
          yield* reconcile;
          const remade = yield* lines;
          assert.include(remade, `A www.example.com ${NODE_IP}`, "a record gone is made again");

          const inUse = yield* Effect.flip(
            integrations.delete(scene.admin, scene.org, integration.id),
          );
          assert.strictEqual(inUse._tag, "Conflict");
          yield* domains.release(scene.admin, web.unit.id, domain.id);
          yield* reconcile;
          yield* expectLines([]);
          yield* expectUntracked;
          yield* integrations.delete(scene.admin, scene.org, integration.id);
        }),
      ),
    );

    it.effect("attaches an integration and turns provisioning on in one update, and back", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const integration = yield* cloudflare(scene);
          const web = yield* webUnit(scene);
          const { domain } = yield* domains.claim(scene.admin, web.unit.id, {
            portId: web.port.id,
            hostname: "www.example.com",
          });
          const on = yield* domains.update(scene.admin, web.unit.id, domain.id, {
            dnsIntegrationId: integration.id,
            provisionDns: true,
            proxied: true,
          });
          assert.strictEqual(on.dnsIntegrationId, integration.id);
          assert.deepStrictEqual(on.dns, { state: "pending", detail: null });
          assert.strictEqual(
            TestCatalog.asHttp(on).routeRevision,
            TestCatalog.asHttp(domain).routeRevision + 1,
          );
          yield* reconcile;
          yield* expectLines([
            `A www.example.com ${NODE_IP} proxied`,
            `TXT _alloco-verify.www.example.com "${TestCatalog.asHttp(domain).verification.value}"`,
          ]);
          const off = yield* domains.update(scene.admin, web.unit.id, domain.id, {
            dnsIntegrationId: null,
            provisionDns: false,
            proxied: false,
          });
          assert.strictEqual(off.dnsIntegrationId, null);
          assert.strictEqual(off.dns, null);
          yield* reconcile;
          yield* expectLines([]);
          yield* expectUntracked;
        }),
      ),
    );

    it.effect("puts records changed or renamed at Cloudflare back by id, and deletes them", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const fake = yield* control;
          const integration = yield* cloudflare(scene);
          const web = yield* webUnit(scene);
          const game = yield* gameUnit(scene);
          const { domain } = yield* domains.claim(scene.admin, web.unit.id, {
            portId: web.port.id,
            hostname: "www.example.com",
            dnsIntegrationId: integration.id,
            provisionDns: true,
            proxied: true,
          });
          const name = yield* direct(scene, game, "play.example.com", integration.id);
          yield* reconcile;
          const wanted = yield* lines;
          const before = yield* zone;
          const idOf = (prefix: string) =>
            before.find((record) => record.line.startsWith(prefix))?.id ?? "";
          yield* fake.edit(idOf("A www"), { content: "198.51.100.9", proxied: false });
          yield* fake.edit(idOf("TXT"), { name: "_renamed.www.example.com" });
          yield* fake.edit(idOf("A play"), { content: "198.51.100.10" });
          yield* reconcile;
          yield* expectLines(wanted);
          const after = yield* zone;
          assert.deepStrictEqual(
            Arr.sort(
              Arr.map(after, (record) => record.id),
              Order.String,
            ),
            Arr.sort(
              Arr.map(before, (record) => record.id),
              Order.String,
            ),
            "put back in place, never made again",
          );

          yield* fake.edit(idOf("A play"), { name: "elsewhere.example.com" });
          yield* domains.release(scene.admin, web.unit.id, domain.id);
          yield* domains.release(scene.admin, game.unit.id, name.id);
          yield* reconcile;
          yield* expectLines([]);
          yield* expectUntracked;
        }),
      ),
    );

    it.effect("activates a proxied claim whose name resolves to Cloudflare's edge", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          yield* (yield* CaddySync).refreshCloudflare;
          const integration = yield* cloudflare(scene);
          const web = yield* webUnit(scene);
          const { domain } = yield* domains.claim(scene.admin, web.unit.id, {
            portId: web.port.id,
            hostname: "www.example.com",
            dnsIntegrationId: integration.id,
            provisionDns: true,
            proxied: true,
          });
          yield* reconcile;
          scene.records.set("www.example.com", ["173.245.48.10"]);
          const { verification } = TestCatalog.asHttp(domain);
          scene.txt.set(verification.name, [[verification.value]]);
          const state = yield* domains.checkDns(domain.id);
          assert.strictEqual(state, "active");
        }),
      ),
    );

    it.effect("points a direct domain at the node, keeps it across a move, and drops it", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const units = yield* Units;
          const integration = yield* cloudflare(scene);
          const game = yield* gameUnit(scene);
          const live = yield* (yield* EventBus).subscribe({});
          const name = yield* direct(scene, game, "play.example.com", integration.id);
          assert.deepStrictEqual(
            { kind: name.kind, dns: name.dns, integration: name.dnsIntegrationId },
            {
              kind: "direct",
              dns: { state: "pending", detail: null },
              integration: integration.id,
            },
          );
          yield* reconcile;
          yield* expectLines([`A play.example.com ${NODE_IP}`]);
          const [synced] = yield* listOf(scene, game.unit.id);
          assert.deepStrictEqual(synced?.dns, { state: "synced", detail: null });
          const first = yield* zone;

          yield* units.updatePort(scene.admin, game.unit.id, game.port.id, { hostPort: 30_001 });
          yield* reconcile;
          const second = yield* zone;
          assert.deepStrictEqual(second, first, "A/AAAA records do not carry the port");
          const [kept] = yield* listOf(scene, game.unit.id);
          assert.strictEqual(kept?.id, name.id);

          yield* units.updatePort(scene.admin, game.unit.id, game.port.id, { hostPort: null });
          const unpublished = yield* listOf(scene, game.unit.id);
          assert.deepStrictEqual(unpublished, [], "unpublishing drops it");
          yield* reconcile;
          yield* expectLines([]);
          yield* expectUntracked;
          const events = yield* announced(live, name.id);
          assert.deepStrictEqual(events, [
            "resource.changed domain",
            "resource.changed domain",
            "resource.deleted",
          ]);
        }).pipe(Effect.scoped),
      ),
    );

    it.effect("drops a direct domain and its records with its port or its unit", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const units = yield* Units;
          const fake = yield* control;
          const integration = yield* cloudflare(scene);
          const game = yield* gameUnit(scene, true);
          const live = yield* (yield* EventBus).subscribe({});
          const play = yield* direct(scene, game, "play.example.com", integration.id);
          yield* reconcile;
          yield* expectLines([`A play.example.com ${NODE_IP}`]);
          yield* units.removePort(scene.admin, game.unit.id, game.port.id);
          const left = yield* listOf(scene, game.unit.id);
          assert.deepStrictEqual(left, []);
          yield* reconcile;
          yield* expectLines([]);
          yield* expectUntracked;
          const portGone = yield* announced(live, play.id);
          assert.include(portGone, "resource.deleted");

          const again = yield* units.addPort(scene.admin, game.unit.id, {
            containerPort: 25_565,
            protocol: "tcp",
            hostPort: 30_002,
          });
          const lobby = yield* direct(
            scene,
            { unit: game.unit, port: again },
            "lobby.example.com",
            integration.id,
          );
          yield* reconcile;
          yield* expectLines([`A lobby.example.com ${NODE_IP}`]);
          yield* fake.down(true);
          yield* TestCatalog.retire(game.unit.id);
          const unitGone = yield* announced(live, lobby.id);
          assert.include(unitGone, "resource.deleted");
          yield* reconcile;
          const outlived = yield* tracked;
          assert.lengthOf(outlived, 1, "a tracked record outlives its domain until deleted");
          yield* fake.down(false);
          yield* reconcile;
          yield* expectLines([]);
          yield* expectUntracked;
        }).pipe(Effect.scoped),
      ),
    );

    it.effect(
      "leaves a record it did not create alone, retries on demand, and deleting the unit removes only its own",
      () =>
        onNode((scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const fake = yield* control;
            const foreign = yield* fake.seed("example.com", {
              type: "A",
              name: "play.example.com",
              content: "198.51.100.1",
              proxied: false,
            });
            const integration = yield* cloudflare(scene);
            const game = yield* gameUnit(scene);
            const name = yield* direct(scene, game, "play.example.com", integration.id);
            yield* reconcile;
            const [listed] = yield* listOf(scene, game.unit.id);
            assert.strictEqual(listed?.dns?.state, "conflict");
            assert.include(listed?.dns?.detail ?? "", "not created by alloco");

            const retried = yield* domains.retry(scene.admin, game.unit.id, name.id);
            assert.deepStrictEqual(retried.dns, { state: "pending", detail: null });
            yield* reconcile;
            const [still] = yield* listOf(scene, game.unit.id);
            assert.strictEqual(still?.dns?.state, "conflict", "the record is still in the way");

            yield* TestCatalog.retire(game.unit.id);
            yield* reconcile;
            yield* expectLines(["A play.example.com 198.51.100.1"]);
            const writes = yield* fake.writes;
            assert.isFalse(
              writes.some((write) => write.endsWith(foreign)),
              "the foreign record was never updated or deleted",
            );
            yield* expectUntracked;
          }),
        ),
    );

    it.effect("retries a failed direct domain at once, and syncs it", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const fake = yield* control;
          const settle = TestClock.adjust("2 seconds");
          const integration = yield* cloudflare(scene);
          const game = yield* gameUnit(scene);
          yield* settle;
          yield* fake.down(true);
          const name = yield* direct(scene, game, "play.example.com", integration.id);
          yield* settle;
          const [failed] = yield* listOf(scene, game.unit.id);
          assert.strictEqual(failed?.dns?.state, "failed");
          yield* fake.down(false);
          const retried = yield* domains.retry(scene.admin, game.unit.id, name.id);
          assert.deepStrictEqual(retried.dns, { state: "pending", detail: null });
          yield* settle;
          const [synced] = yield* listOf(scene, game.unit.id);
          assert.deepStrictEqual(synced?.dns, { state: "synced", detail: null });
          yield* expectLines([`A play.example.com ${NODE_IP}`]);
        }),
      ),
    );

    it.effect("moves a direct domain's records to another integration, leaving none behind", () =>
      onNode(
        (scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const integrations = yield* Integrations;
            const fake = yield* control;
            const first = yield* cloudflare(scene);
            const second = yield* cloudflare(scene, "Cloudflare again", OTHER_TOKEN);
            const game = yield* gameUnit(scene);
            const name = yield* direct(scene, game, "play.example.com", first.id);
            yield* reconcile;
            const [before] = yield* zone;
            const moved = yield* domains.update(scene.admin, game.unit.id, name.id, {
              dnsIntegrationId: second.id,
              provisionDns: true,
              originLock: false,
              proxied: false,
            });
            assert.deepStrictEqual(
              { integration: moved.dnsIntegrationId, dns: moved.dns },
              { integration: second.id, dns: { state: "pending", detail: null } },
            );
            yield* reconcile;
            const after = yield* zone;
            assert.deepStrictEqual(
              Arr.map(after, (record) => record.line),
              [`A play.example.com ${NODE_IP}`],
            );
            assert.notStrictEqual(after[0]?.id, before?.id, "made again through the new one");
            const writes = yield* fake.writes;
            assert.include(writes, `deleteRecord ${before?.id}`);
            const rows = yield* select`SELECT integration_id FROM dns_record`;
            assert.deepStrictEqual(rows, [[second.id]]);
            yield* integrations.delete(scene.admin, scene.org, first.id);
          }),
        {
          zones: [{ name: "example.com", tokens: [TOKEN, OTHER_TOKEN] }],
        },
      ),
    );

    it.effect("asks Cloudflare on retry instead of trusting the records it stored", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const fake = yield* control;
          const settle = TestClock.adjust("2 seconds");
          const integration = yield* cloudflare(scene);
          const game = yield* gameUnit(scene);
          const name = yield* direct(scene, game, "play.example.com", integration.id);
          yield* settle;
          const [made] = yield* zone;
          yield* fake.drop(made?.id ?? assert.fail("the record was made"));
          yield* fake.down(true);
          yield* domains.retry(scene.admin, game.unit.id, name.id);
          yield* settle;
          const [unreachable] = yield* listOf(scene, game.unit.id);
          assert.strictEqual(unreachable?.dns?.state, "failed");

          yield* fake.down(false);
          yield* domains.retry(scene.admin, game.unit.id, name.id);
          yield* settle;
          const [synced] = yield* listOf(scene, game.unit.id);
          assert.deepStrictEqual(synced?.dns, { state: "synced", detail: null });
          yield* expectLines([`A play.example.com ${NODE_IP}`]);
        }),
      ),
    );

    it.effect("reports nothing from a pass that wrote at the integration a domain left", () =>
      onNode(
        (scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const fake = yield* control;
            const first = yield* cloudflare(scene);
            const second = yield* cloudflare(scene, "Cloudflare again", OTHER_TOKEN);
            const game = yield* gameUnit(scene);
            const name = yield* direct(scene, game, "play.example.com", first.id);
            yield* fake.before(
              "createRecord",
              Effect.orDie(
                domains.update(scene.admin, game.unit.id, name.id, {
                  dnsIntegrationId: second.id,
                }),
              ),
            );
            yield* reconcile;
            const [moved] = yield* listOf(scene, game.unit.id);
            assert.deepStrictEqual(moved?.dns, { state: "pending", detail: null });
            yield* reconcile;
            const [synced] = yield* listOf(scene, game.unit.id);
            assert.deepStrictEqual(synced?.dns, { state: "synced", detail: null });
            const rows = yield* select`SELECT integration_id FROM dns_record`;
            assert.deepStrictEqual(rows, [[second.id]]);
          }),
        {
          zones: [{ name: "example.com", tokens: [TOKEN, OTHER_TOKEN] }],
        },
      ),
    );

    it.effect("keeps its TXT records beside other TXT records at the same name", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const fake = yield* control;
          const foreign = yield* fake.seed("example.com", {
            type: "TXT",
            name: "_alloco-verify.example.com",
            content: '"v=spf1 -all"',
            proxied: false,
          });
          const integration = yield* cloudflare(scene);
          const web = yield* webUnit(scene);
          const provisioned = (hostname: string) =>
            domains.claim(scene.admin, web.unit.id, {
              portId: web.port.id,
              hostname,
              dnsIntegrationId: integration.id,
              provisionDns: true,
            });
          const apex = yield* provisioned("example.com");
          const wildcard = yield* provisioned("*.example.com");
          const apexProof = TestCatalog.asHttp(apex.domain).verification;
          const wildcardProof = TestCatalog.asHttp(wildcard.domain).verification;
          assert.strictEqual(apexProof.name, wildcardProof.name);
          yield* reconcile;
          yield* expectLines(
            Arr.sort(
              [
                `A *.example.com ${NODE_IP}`,
                `A example.com ${NODE_IP}`,
                `TXT _alloco-verify.example.com "${apexProof.value}"`,
                `TXT _alloco-verify.example.com "${wildcardProof.value}"`,
                'TXT _alloco-verify.example.com "v=spf1 -all"',
              ],
              Order.String,
            ),
          );
          const listed = yield* domains.list(scene.admin, web.unit.id);
          assert.deepStrictEqual(
            Arr.map(listed.value, (domain) => domain.dns),
            [
              { state: "synced", detail: null },
              { state: "synced", detail: null },
            ],
          );

          yield* domains.release(scene.admin, web.unit.id, wildcard.domain.id);
          yield* reconcile;
          yield* expectLines([
            `A example.com ${NODE_IP}`,
            `TXT _alloco-verify.example.com "${apexProof.value}"`,
            'TXT _alloco-verify.example.com "v=spf1 -all"',
          ]);
          const writes = yield* fake.writes;
          assert.isFalse(
            writes.some((write) => write.endsWith(foreign)),
            "the foreign record was never updated or deleted",
          );
        }),
      ),
    );

    it.effect("creates nothing for a claim released while its pass looked it up", () =>
      onNode(
        (scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const integrations = yield* Integrations;
            const fake = yield* control;
            const integration = yield* cloudflare(scene);
            const web = yield* webUnit(scene);
            const { domain } = yield* domains.claim(scene.admin, web.unit.id, {
              portId: web.port.id,
              hostname: "www.example.com",
              dnsIntegrationId: integration.id,
              provisionDns: true,
            });
            yield* fake.before(
              "listRecords",
              Effect.gen(function* () {
                yield* domains.release(scene.admin, web.unit.id, domain.id);
                yield* integrations.update(scene.admin, scene.org, integration.id, {
                  revision: integration.revision,
                  address: "example.org",
                  credential: Redacted.make(OTHER_TOKEN),
                });
              }).pipe(Effect.orDie),
            );
            yield* reconcile;
            yield* reconcile;
            yield* expectLines([]);
            yield* expectUntracked;
            const writes = yield* fake.writes;
            assert.deepStrictEqual(writes, []);
          }),
        {
          zones: [
            { name: "example.com", tokens: [TOKEN] },
            { name: "example.org", tokens: [OTHER_TOKEN] },
          ],
        },
      ),
    );

    it.effect("runs one pass per burst of wakes, and retries a refused record after a minute", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const records = yield* DnsRecords;
          const fake = yield* control;
          const integration = yield* cloudflare(scene);
          const web = yield* webUnit(scene);
          const settle = TestClock.adjust("2 seconds");
          const expectDns = (state: string) =>
            Effect.map(domains.list(scene.admin, web.unit.id), (listed) =>
              assert.strictEqual(listed.value[0]?.dns?.state, state),
            );
          yield* settle;
          yield* fake.down(true);
          const before = yield* fake.calls;
          const { domain } = yield* domains.claim(scene.admin, web.unit.id, {
            portId: web.port.id,
            hostname: "www.example.com",
            dnsIntegrationId: integration.id,
            provisionDns: true,
          });
          yield* Effect.repeat(records.wake, { times: 3 });
          yield* settle;
          const burst = yield* fake.calls;
          assert.strictEqual(
            burst - before,
            3,
            "one pass tried each record once, and the claim's check asked for its zone",
          );
          yield* expectDns("failed");

          yield* fake.down(false);
          yield* domains.retry(scene.admin, web.unit.id, domain.id);
          yield* settle;
          yield* expectDns("synced");
          const synced = (yield* fake.writes).length;
          for (const proxied of [true, false, true]) {
            yield* domains.update(scene.admin, web.unit.id, domain.id, { proxied });
            yield* TestClock.adjust("100 millis");
          }
          yield* settle;
          const toggled = yield* fake.writes;
          assert.deepStrictEqual(
            Arr.map(toggled.slice(synced), (write) => write.split(" ")[0]),
            ["updateRecord"],
            "three quick commits, one pass",
          );
          yield* fake.down(true);
          yield* domains.update(scene.admin, web.unit.id, domain.id, { proxied: false });
          yield* settle;
          const outage = yield* fake.calls;

          for (const _ of Arr.range(1, 3)) {
            yield* records.wake;
            yield* settle;
          }
          const waited = yield* fake.calls;
          assert.strictEqual(waited, outage, "unchanged records wait out the minute");

          yield* fake.down(false);
          yield* domains.update(scene.admin, web.unit.id, domain.id, { proxied: true });
          yield* settle;
          yield* expectDns("synced");

          yield* fake.down(true);
          yield* domains.update(scene.admin, web.unit.id, domain.id, { proxied: false });
          yield* settle;
          yield* fake.down(false);
          yield* records.wake;
          yield* settle;
          yield* expectDns("failed");
          yield* TestClock.adjust("1 minute");
          yield* records.wake;
          yield* settle;
          yield* expectDns("synced");
          yield* expectLines([
            `A www.example.com ${NODE_IP}`,
            `TXT _alloco-verify.www.example.com "${TestCatalog.asHttp(domain).verification.value}"`,
          ]);
        }),
      ),
    );

    it.effect("adopts the record of a create whose answer was lost, exactly once", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const fake = yield* control;
          const integration = yield* cloudflare(scene);
          const game = yield* gameUnit(scene);
          yield* fake.failNext("createRecord", { applied: true });
          yield* direct(scene, game, "play.example.com", integration.id);
          yield* reconcile;
          yield* reconcile;
          const records = yield* zone;
          assert.deepStrictEqual(
            Arr.map(records, (record) => record.line),
            [`A play.example.com ${NODE_IP}`],
          );
          const writes = yield* fake.writes;
          const creates = writes.filter((write) => write.startsWith("createRecord"));
          assert.strictEqual(creates.length, 1);
          const rows = yield* tracked;
          assert.deepStrictEqual(
            Arr.map(rows, ([, record]) => record),
            [records[0]?.id],
          );
          const [listed] = yield* listOf(scene, game.unit.id);
          assert.strictEqual(listed?.dns?.state, "synced");
        }),
      ),
    );

    it.effect("stores the id of a record it adopts before changing it", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const fake = yield* control;
          const readDb = yield* ReadDb;
          const integration = yield* cloudflare(scene);
          const web = yield* webUnit(scene);
          yield* fake.failNext("createRecord", { applied: true });
          const { domain } = yield* domains.claim(scene.admin, web.unit.id, {
            portId: web.port.id,
            hostname: "www.example.com",
            dnsIntegrationId: integration.id,
            provisionDns: true,
          });
          yield* reconcile;
          const [made] = yield* zone;
          let storedFirst: boolean | undefined;
          yield* fake.before(
            "updateRecord",
            Effect.map(
              tracked.pipe(Effect.provideService(ReadDb, readDb), Effect.orDie),
              (rows) => {
                storedFirst = rows.some(([, record]) => record === made?.id);
              },
            ),
          );
          yield* domains.update(scene.admin, web.unit.id, domain.id, { proxied: true });
          yield* reconcile;
          assert.isTrue(storedFirst, "the id was stored before the record was updated");
          yield* expectLines([
            `A www.example.com ${NODE_IP} proxied`,
            `TXT _alloco-verify.www.example.com "${TestCatalog.asHttp(domain).verification.value}"`,
          ]);
        }),
      ),
    );

    it.effect("retires only a record of the row's exact type, name and marker", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const fake = yield* control;
          const integration = yield* cloudflare(scene);
          const game = yield* gameUnit(scene);
          yield* fake.failNext("createRecord");
          const name = yield* direct(scene, game, "play.example.com", integration.id);
          yield* reconcile;
          const rows = yield* tracked;
          const row = rows[0]?.[0];
          const copied = yield* fake.seed("example.com", {
            type: "TXT",
            name: "play.example.com",
            content: '"copied by hand"',
            proxied: false,
            comment: `alloco ${String(row)}`,
          });
          yield* domains.release(scene.admin, game.unit.id, name.id);
          yield* reconcile;
          yield* expectLines(['TXT play.example.com "copied by hand"']);
          const writes = yield* fake.writes;
          assert.isFalse(writes.some((write) => write.endsWith(copied)));
          yield* expectUntracked;
        }),
      ),
    );
  });

  describe("catalog/Domains direct", () => {
    it.effect("picks the kind from the port and refuses what a TCP or UDP port cannot take", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const units = yield* Units;
          const integration = yield* cloudflare(scene);
          const other = yield* (yield* Integrations).create(scene.admin, scene.org, {
            name: "Elsewhere",
            kind: "cloudflare",
            address: "example.org",
            credential: Redacted.make(TOKEN),
          });
          const game = yield* gameUnit(scene, true);
          const hidden = yield* units.addPort(scene.admin, game.unit.id, {
            containerPort: 7777,
            protocol: "udp",
          });
          const claim = (input: {
            readonly portId?: Ids.PortId;
            readonly hostname?: string;
            readonly dnsIntegrationId?: Ids.IntegrationId | null;
            readonly originLock?: boolean;
            readonly provisionDns?: boolean;
            readonly proxied?: boolean;
          }) =>
            domains
              .claim(scene.admin, game.unit.id, {
                portId: game.port.id,
                hostname: "play.example.com",
                dnsIntegrationId: integration.id,
                ...input,
              })
              .pipe(
                Effect.map(({ domain }) => domain.kind),
                Effect.catchTags({
                  Invalid: (error) => Effect.succeed(`${error.code}: ${error.detail}`),
                }),
              );
          const refused = yield* Effect.all(
            [
              claim({ hostname: "*.example.com" }),
              claim({ originLock: true }),
              claim({ proxied: true }),
              claim({ provisionDns: false }),
              claim({ dnsIntegrationId: null }),
            ],
            { concurrency: 1 },
          );
          assert.deepStrictEqual(refused, [
            "invalid_domain: *.example.com: A TCP or UDP port's domain is one exact hostname.",
            "invalid_domain: play.example.com: Origin lock guards HTTP ports the gateway serves, not TCP or UDP ports.",
            "invalid_domain: play.example.com: Cloudflare's proxy carries HTTP only; a TCP or UDP port's records stay DNS-only.",
            "invalid_domain: play.example.com: A TCP or UDP port's domain is its DNS records; alloco always keeps them.",
            "invalid_domain: play.example.com: alloco keeps a TCP or UDP port's A/AAAA records through a Cloudflare integration. Attach one.",
          ]);
          const others = yield* Effect.all(
            [
              claim({ portId: hidden.id, hostname: "hidden.example.com" }),
              claim({ hostname: "play2.example.com", dnsIntegrationId: other.id }),
              claim({ hostname: "web.example.com", portId: game.http?.id ?? hidden.id }),
              claim({ hostname: "web2.example.com", provisionDns: true }),
            ],
            { concurrency: 1 },
          );
          assert.deepStrictEqual(others, [
            "invalid_domain: hidden.example.com: Publish the port on a host port first.",
            "invalid_domain: play2.example.com: The integration only edits the example.org zone.",
            "http",
            "direct",
          ]);

          const held = (yield* domains.list(scene.admin, game.unit.id)).value.find(
            (domain) => domain.hostname === "web2.example.com",
          );
          if (held === undefined) return assert.fail("the direct domain is listed");
          assert.strictEqual(held.kind, "direct");
          const update = (input: Parameters<typeof domains.update>[3]) =>
            refusal(domains.update(scene.admin, game.unit.id, held.id, input));
          const updates = yield* Effect.all(
            [
              update({ dnsIntegrationId: null }),
              update({ originLock: true }),
              update({ proxied: true }),
              update({ provisionDns: false }),
              update({ dnsIntegrationId: other.id }),
            ],
            { concurrency: 1 },
          );
          assert.deepStrictEqual(updates, ["Invalid", "Invalid", "Invalid", "Invalid", "Invalid"]);
        }),
      ),
    );

    it.effect("holds a direct domain's hostname alone, against either kind and the panel", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const integration = yield* cloudflare(scene);
          const web = yield* webUnit(scene);
          const game = yield* gameUnit(scene);
          const name = (hostname: string) => direct(scene, game, hostname, integration.id);
          const { domain: www } = yield* domains.claim(scene.admin, web.unit.id, {
            portId: web.port.id,
            hostname: "www.example.com",
          });
          TestCatalog.pointHere(scene, www);
          const served = yield* domains.checkDns(www.id);
          assert.strictEqual(served, "active");
          yield* name("play.example.com");
          yield* domains.setPanelHostname(scene.admin, { hostname: "panel.example.com" });
          const refused = yield* Effect.all(
            [
              refusal(name("www.example.com")),
              refusal(name("play.example.com")),
              refusal(name("panel.example.com")),
              refusal(
                domains.claim(scene.admin, web.unit.id, {
                  portId: web.port.id,
                  hostname: "play.example.com",
                }),
              ),
              refusal(domains.setPanelHostname(scene.admin, { hostname: "play.example.com" })),
            ],
            { concurrency: 1 },
          );
          assert.deepStrictEqual(refused, [
            "Conflict",
            "Conflict",
            "Invalid",
            "Conflict",
            "Conflict",
          ]);
          assert.lengthOf((yield* domains.list(scene.admin, game.unit.id)).value, 1);
        }),
      ),
    );

    it.effect("takes a name another project only claimed, whose claim then goes", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const integration = yield* cloudflare(scene);
          const web = yield* webUnit(scene);
          const game = yield* gameUnit(scene);
          // Anyone may claim any name: a claim that proved nothing keeps nobody off it.
          yield* domains.claim(scene.admin, web.unit.id, {
            portId: web.port.id,
            hostname: "play.example.com",
          });
          const name = yield* direct(scene, game, "play.example.com", integration.id);
          assert.deepStrictEqual(name.dns, { state: "pending", detail: null });
          const dropped = yield* listOf(scene, web.unit.id);
          assert.deepStrictEqual(dropped, []);
          const late = yield* refusal(
            domains.claim(scene.admin, web.unit.id, {
              portId: web.port.id,
              hostname: "play.example.com",
            }),
          );
          assert.strictEqual(late, "Conflict");
        }),
      ),
    );

    it.effect("keeps another project's direct domain and verified wildcard out of each other", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const integration = yield* cloudflare(scene);
          const web = yield* webUnit(scene);
          const game = yield* gameUnit(scene);
          const conflict = <A, R>(
            call: Effect.Effect<A, Effect.Error<ReturnType<typeof domains.claim>>, R>,
          ) =>
            call.pipe(
              Effect.as("claimed"),
              Effect.catchTags({
                Conflict: (error) => Effect.succeed(`${error.code}: ${error.detail}`),
              }),
            );
          const wildcard = (hostname: string) =>
            domains.claim(scene.admin, web.unit.id, {
              portId: web.port.id,
              hostname,
              dnsIntegrationId: integration.id,
            });

          yield* wildcard("*.example.com");
          const early = yield* direct(scene, game, "early.example.com", integration.id);
          const waited = yield* listOf(scene, web.unit.id);
          assert.deepStrictEqual(waited, [], "the direct domain holds its name: the wildcard goes");
          const kept = yield* listOf(scene, game.unit.id);
          assert.deepStrictEqual(
            Arr.map(kept, (domain) => domain.id),
            [early.id],
          );
          const overEarly = yield* conflict(wildcard("*.example.com"));
          assert.strictEqual(
            overEarly,
            "hostname_taken: *.example.com overlaps early.example.com in another project. Choose a different domain.",
          );

          yield* domains.release(scene.admin, game.unit.id, early.id);
          const { domain: zone } = yield* wildcard("*.example.com");
          TestCatalog.pointHere(scene, zone);
          const active = yield* domains.checkDns(zone.id);
          assert.strictEqual(active, "active");
          const underWildcard = yield* conflict(
            direct(scene, game, "play.example.com", integration.id),
          );
          assert.strictEqual(
            underWildcard,
            "hostname_taken: play.example.com overlaps *.example.com in another project. Choose a different domain.",
          );

          yield* domains.release(scene.admin, web.unit.id, zone.id);
          yield* direct(scene, game, "play.example.com", integration.id);
          const overDirect = yield* conflict(wildcard("*.example.com"));
          assert.strictEqual(
            overDirect,
            "hostname_taken: *.example.com overlaps play.example.com in another project. Choose a different domain.",
          );
        }),
      ),
    );

    it.effect("lets one project hold a wildcard and a direct domain under it, either way", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const integration = yield* cloudflare(scene);
          const game = yield* gameUnit(scene, true);
          const http = game.http ?? assert.fail("the game unit has an HTTP port");
          yield* direct(scene, game, "play.example.com", integration.id);
          const { domain: zone } = yield* domains.claim(scene.admin, game.unit.id, {
            portId: http.id,
            hostname: "*.example.com",
            dnsIntegrationId: integration.id,
          });
          TestCatalog.pointHere(scene, zone);
          const active = yield* domains.checkDns(zone.id);
          assert.strictEqual(active, "active");
          yield* direct(scene, game, "mc.example.com", integration.id);
          const held = yield* listOf(scene, game.unit.id);
          assert.deepStrictEqual(
            Arr.map(held, (domain) => `${domain.kind} ${domain.hostname}`),
            ["direct play.example.com", "http *.example.com", "direct mc.example.com"],
          );
        }),
      ),
    );

    it.effect(
      "refuses, in the database itself, a second holder of a hostname or a wrong kind",
      () =>
        onNode((scene) =>
          Effect.gen(function* () {
            const domains = yield* Domains;
            const commits = yield* CommitCoordinator;
            const integration = yield* cloudflare(scene);
            const web = yield* webUnit(scene);
            const game = yield* gameUnit(scene);
            const { domain: www } = yield* domains.claim(scene.admin, web.unit.id, {
              portId: web.port.id,
              hostname: "www.example.com",
            });
            TestCatalog.pointHere(scene, www);
            const served = yield* domains.checkDns(www.id);
            assert.strictEqual(served, "active");
            const insert = (port: Ids.PortId, hostname: string, heldAt: number | null) =>
              Ids.make("dom").pipe(
                Effect.flatMap((id) =>
                  commits.commit(
                    SqlClient.SqlClient.use((sql) =>
                      Effect.as(
                        sql`
                        INSERT INTO domain_claim
                          (id, port_id, kind, hostname, dns_integration_id, dns_provision,
                            dns_state, held_at, created_at, updated_at)
                        VALUES (${id}, ${port}, 'direct', ${hostname}, ${integration.id}, 1,
                          'pending', ${heldAt}, 0, 0)
                      `,
                        { result: undefined },
                      ),
                    ),
                  ),
                ),
                Effect.as("inserted"),
                Effect.catchCause(() => Effect.succeed("refused")),
              );
            const inserts = yield* Effect.all(
              [
                insert(game.port.id, "www.example.com", 1),
                insert(web.port.id, "web.example.com", null),
                insert(game.port.id, "www.example.com", null),
                insert(game.port.id, "game.example.com", 1),
              ],
              { concurrency: 1 },
            );
            assert.deepStrictEqual(
              inserts,
              ["refused", "refused", "inserted", "inserted"],
              "a claim that only waits shares its hostname",
            );
          }),
        ),
    );

    it.effect("keeps, in the database itself, the http flag of a port with domains", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const commits = yield* CommitCoordinator;
          const integration = yield* cloudflare(scene);
          const game = yield* gameUnit(scene, true);
          const http = game.http ?? assert.fail("the game unit has an HTTP port");
          const bare = yield* (yield* Units).addPort(scene.admin, game.unit.id, {
            containerPort: 9090,
            protocol: "tcp",
          });
          yield* direct(scene, game, "play.example.com", integration.id);
          yield* domains.claim(scene.admin, game.unit.id, {
            portId: http.id,
            hostname: "www.example.com",
          });
          const flag = (port: Ids.PortId, value: 0 | 1) =>
            commits
              .commit(
                SqlClient.SqlClient.use((sql) =>
                  Effect.as(sql`UPDATE unit_port SET http = ${value} WHERE id = ${port}`, {
                    result: undefined,
                  }),
                ),
              )
              .pipe(
                Effect.as("updated"),
                Effect.catchCause(() => Effect.succeed("refused")),
              );
          const updates = yield* Effect.all(
            [flag(game.port.id, 1), flag(http.id, 0), flag(bare.id, 1)],
            { concurrency: 1 },
          );
          assert.deepStrictEqual(updates, ["refused", "refused", "updated"]);
        }),
      ),
    );

    it.effect("keeps ALLOCO_DOMAIN on the first http domain, even after an older direct one", () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const domains = yield* Domains;
          const integration = yield* cloudflare(scene);
          const game = yield* gameUnit(scene, true);
          const first = yield* domains.claim(scene.admin, game.unit.id, {
            portId: game.port.id,
            hostname: "play.example.com",
            dnsIntegrationId: integration.id,
          });
          assert.deepStrictEqual(first.primary, { before: null, after: null, changed: false });
          yield* TestClock.adjust("1 second");
          const second = yield* domains.claim(scene.admin, game.unit.id, {
            portId: game.http?.id ?? game.port.id,
            hostname: "www.example.com",
          });
          assert.deepStrictEqual(second.primary, {
            before: null,
            after: "www.example.com",
            changed: true,
          });
          const released = yield* domains.release(scene.admin, game.unit.id, first.domain.id);
          assert.isFalse(released.changed);
        }),
      ),
    );
  });
});
