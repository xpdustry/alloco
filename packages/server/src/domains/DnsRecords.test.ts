import { Access, type Gateway, Ids } from "@alloco/contract";
import { EventBus, type Signal } from "@alloco/core/events/EventBus.ts";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as EffectLogger from "effect/Logger";
import * as Order from "effect/Order";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";

import { join, refusal, select } from "#access/TestAccess.ts";
import { Integrations } from "#catalog/Integrations.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import { Units } from "#catalog/Units.ts";
import { installationId, ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { CaddySync } from "./CaddySync.ts";
import { DnsRecords } from "./DnsRecords.ts";
import { Domains } from "./Domains.ts";
import * as FakeCloudflareDns from "./FakeCloudflareDns.ts";

type Scene = TestCatalog.Scene;
const { TOKEN, OTHER_TOKEN, NODE_IP, gameUnit, cloudflare, direct } = TestCatalog;
const onNode = TestCatalog.gatewayTest();

const provision = (
  scene: Scene,
  web: TestCatalog.Target,
  integration: Ids.IntegrationId,
  proxied = false,
) =>
  TestCatalog.claim(scene, web, "www.example.com", {
    dnsIntegrationId: integration,
    provisionDns: true,
    proxied,
  });

const alternate = (scene: Scene) =>
  cloudflare(scene, scene.org, "example.com", OTHER_TOKEN, "Cloudflare again");

const listOf = (scene: Scene, unit: Ids.UnitId) =>
  Effect.flatMap(Domains, (domains) =>
    Effect.map(domains.list(scene.admin, unit), ({ value }) => value),
  );

/** The hostnames listed as the unit's primary: one, unless it has no domain. */
const primariesOf = (scene: Scene, unit: Ids.UnitId) =>
  Effect.map(listOf(scene, unit), (listed) =>
    Arr.map(
      Arr.filter(listed, (domain) => domain.primary),
      (domain) => domain.hostname,
    ),
  );

const reconcile = Effect.flatMap(DnsRecords, (records) => records.reconcile);

const control = FakeCloudflareDns.FakeCloudflareDnsControl;

/** Cloudflare's records as `TYPE name content` lines. */
const zone = Effect.flatMap(control, (fake) =>
  Effect.map(fake.records, (records) =>
    Arr.map(records, (record) => ({
      line: `${record.type} ${record.name} ${record.content}${record.proxied === true ? " proxied" : ""}`,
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

/** The types of the committed events about `id` among `signals`. */
const announced = (signals: ReadonlyArray<Signal>, id: string) =>
  Arr.filterMap(signals, (signal) =>
    signal._tag === "event" && signal.event.resourceId === id
      ? Result.succeed(
          signal.event.type === "resource.changed"
            ? `resource.changed ${signal.event.data.kind}`
            : signal.event.type,
        )
      : Result.failVoid,
  );

const expectLines = (expected: ReadonlyArray<string>) =>
  Effect.map(lines, (found) => assert.deepStrictEqual(found, expected));

const expectUntracked = Effect.map(tracked, (rows) => assert.deepStrictEqual(rows, []));

layer(TestStore.platform, { buildPerTest: true })("catalog DNS records", (it) => {
  describe("catalog/Integrations", () => {
    it.effect(
      "checks a Cloudflare token reads its zone before saving it",
      onNode(
        function* (scene) {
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
          assert.include(refused.message, "can read example.com and its DNS records");
          assert.include(refused.message, "also needs DNS:Edit");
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
        },
        { zones: [{ name: "example.com", tokens: [TOKEN] }] },
      ),
    );
  });

  describe("domains/DnsRecords", () => {
    it.effect(
      "keeps an integration on its zone while Alloco has records there",
      onNode(
        function* (scene) {
          const integrations = yield* Integrations;
          const integration = yield* cloudflare(scene);
          const web = yield* TestCatalog.httpUnit(scene.admin, scene.org);
          yield* provision(scene, web, integration.id);
          yield* reconcile;
          const refused = yield* Effect.flip(
            integrations.update(scene.admin, scene.org, integration.id, {
              revision: integration.revision,
              address: "www.example.com",
            }),
          );
          assert.strictEqual(refused._tag, "Conflict");
          assert.include(
            refused.message,
            "The zone cannot change while alloco keeps 2 DNS records",
          );
        },
        {
          zones: [
            { name: "example.com", tokens: [TOKEN] },
            { name: "www.example.com", tokens: [TOKEN] },
          ],
        },
      ),
    );

    it.effect(
      "keeps a provisioned domain's records by the ids it stored, until released",
      onNode(function* (scene) {
        const domains = yield* Domains;
        const integrations = yield* Integrations;
        const fake = yield* control;
        const integration = yield* cloudflare(scene);
        const web = yield* TestCatalog.httpUnit(scene.admin, scene.org);
        const domain = yield* provision(scene, web, integration.id, true);
        assert.deepStrictEqual(domain.dns, { state: "pending", detail: null });
        yield* reconcile;
        yield* expectLines([
          `A www.example.com ${NODE_IP} proxied`,
          `TXT _alloco-verify.www.example.com "${domain.verification.value}"`,
        ]);
        const rows = yield* tracked;
        const created = yield* zone;
        const installation = yield* installationId;
        assert.deepStrictEqual(
          Arr.sort(
            Arr.map(created, (record) => String(record.comment)),
            Order.String,
          ),
          Arr.sort(
            Arr.map(rows, ([row]) => `alloco ${installation} ${String(row)}`),
            Order.String,
          ),
          "every record names the node and the row that tracks it",
        );
        const listedDomains = yield* domains.list(scene.admin, web.unit.id);
        const [listed] = listedDomains.value;
        assert.deepStrictEqual(listed?.dns, { state: "synced", detail: null });

        yield* (yield* CaddySync).refreshCloudflare;
        scene.records.set(domain.hostname, ["173.245.48.10"]);
        scene.txt.set(domain.verification.name, [[domain.verification.value]]);
        const state = yield* domains.checkDns(domain.id);
        assert.strictEqual(state, "active", "a proxied claim resolves to Cloudflare's edge");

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
    );

    it.effect(
      "puts records changed or renamed at Cloudflare back by id, and deletes them",
      onNode(function* (scene) {
        const domains = yield* Domains;
        const fake = yield* control;
        const integration = yield* cloudflare(scene);
        const web = yield* TestCatalog.httpUnit(scene.admin, scene.org);
        const game = yield* gameUnit(scene);
        const domain = yield* provision(scene, web, integration.id, true);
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
    );

    it.effect(
      "points a direct domain at the node, keeps it across a move, and drops it",
      onNode(function* (scene) {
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
        const signals = yield* Queue.takeAll(live);
        assert.deepStrictEqual(announced(signals, name.id), [
          "resource.changed domain",
          "resource.changed domain",
          "resource.deleted",
        ]);
        const server = announced(signals, game.unit.id);
        assert.include(server, "resource.changed unit", "its next start has another ALLOCO_DOMAIN");
      }),
    );

    it.effect(
      "drops a direct domain and its records with its port or its unit",
      onNode(function* (scene) {
        const units = yield* Units;
        const fake = yield* control;
        const integration = yield* cloudflare(scene);
        const game = yield* gameUnit(scene, scene.org, true);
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
        const portGone = announced(yield* Queue.takeAll(live), play.id);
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
        const unitGone = announced(yield* Queue.takeAll(live), lobby.id);
        assert.include(unitGone, "resource.deleted");
        yield* reconcile;
        const outlived = yield* tracked;
        assert.lengthOf(outlived, 1, "a tracked record outlives its domain until deleted");
        yield* fake.down(false);
        yield* reconcile;
        yield* expectLines([]);
        yield* expectUntracked;
      }),
    );

    it.effect(
      "leaves a record it did not create alone, retries on demand, and deleting the unit removes only its own",
      onNode(function* (scene) {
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
    );

    it.effect(
      "keeps Cloudflare's reason for a forbidden record write, and names DNS:Edit",
      onNode(function* (scene) {
        const domains = yield* Domains;
        const fake = yield* control;
        const settle = TestClock.adjust("2 seconds");
        const integration = yield* cloudflare(scene);
        const game = yield* gameUnit(scene);
        const dnsOf = Effect.map(listOf(scene, game.unit.id), ([listed]) => listed?.dns);
        const hint = "Check that the token has DNS:Edit on this zone.";
        yield* settle;
        yield* fake.failNext("createRecord", { status: 403 });
        const name = yield* direct(scene, game, "play.example.com", integration.id);
        yield* settle;
        assert.deepStrictEqual(yield* dnsOf, {
          state: "failed",
          detail: `Cloudflare refused (createRecord): scripted failure. ${hint}`,
        });
        yield* domains.retry(scene.admin, game.unit.id, name.id);
        yield* settle;
        assert.deepStrictEqual(yield* dnsOf, { state: "synced", detail: null });

        // A record that drifted is put back with an update; a released one goes with a delete.
        const [made] = yield* fake.records;
        yield* fake.edit(made?.id ?? assert.fail("the record was made"), {
          content: "198.51.100.9",
        });
        yield* fake.failNext("updateRecord", { status: 403 });
        yield* domains.retry(scene.admin, game.unit.id, name.id);
        yield* settle;
        assert.deepStrictEqual(yield* dnsOf, {
          state: "failed",
          detail: `Cloudflare refused (updateRecord): scripted failure. ${hint}`,
        });
        const warned: Array<unknown> = [];
        const capture = EffectLogger.make(({ message }) => {
          warned.push(...(Array.isArray(message) ? message : [message]));
        });
        yield* fake.failNext("deleteRecord", { status: 403 });
        yield* domains.release(scene.admin, game.unit.id, name.id);
        yield* reconcile.pipe(
          Effect.provideService(EffectLogger.CurrentLoggers, new Set([capture])),
        );
        assert.include(warned, `Cloudflare refused (deleteRecord): scripted failure. ${hint}`);
      }),
    );

    it.effect(
      "moves a direct domain's records to another integration, leaving none behind",
      onNode(
        function* (scene) {
          const domains = yield* Domains;
          const integrations = yield* Integrations;
          const fake = yield* control;
          const first = yield* cloudflare(scene);
          const second = yield* alternate(scene);
          const game = yield* gameUnit(scene);
          const name = yield* direct(scene, game, "play.example.com", first.id);
          yield* reconcile;
          const [before] = yield* zone;
          const remove = integrations.delete(scene.admin, scene.org, first.id);
          const used = yield* Effect.flip(remove);
          assert.strictEqual(
            used.message,
            "Still in use: play.example.com is kept through it (move it to another integration, or release it).",
          );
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
          yield* fake.failNext("deleteRecord", { status: 403 });
          yield* reconcile;
          const left = yield* Effect.flip(remove);
          assert.strictEqual(
            left.message,
            "Still in use: 1 DNS record alloco created is still to be deleted through it (alloco retries every 10 minutes, and needs the integration to have a token with DNS:Edit on the zone).",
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
          yield* remove;
        },
        {
          zones: [{ name: "example.com", tokens: [TOKEN, OTHER_TOKEN] }],
        },
      ),
    );

    it.effect(
      "refuses to move a direct domain to an integration whose zone is not active",
      onNode(
        function* (scene) {
          const domains = yield* Domains;
          const fake = yield* control;
          const first = yield* cloudflare(scene);
          const second = yield* alternate(scene);
          const game = yield* gameUnit(scene);
          const name = yield* direct(scene, game, "play.example.com", first.id);
          yield* reconcile;
          const before = yield* zone;
          const [listed] = yield* listOf(scene, game.unit.id);
          const move = domains.update(scene.admin, game.unit.id, name.id, {
            dnsIntegrationId: second.id,
          });

          yield* fake.zone("example.com", "pending");
          const refused = yield* Effect.flip(move);
          assert.strictEqual(refused._tag, "Invalid");
          assert.include(refused.message, "Cloudflare holds example.com as pending, not active.");
          yield* reconcile;
          const kept = yield* zone;
          assert.deepStrictEqual(kept, before);
          const [still] = yield* listOf(scene, game.unit.id);
          assert.deepStrictEqual(still, listed);
          const rival = yield* TestCatalog.httpUnit(scene.admin, scene.org, "rival");
          const claimed = yield* refusal(TestCatalog.claim(scene, rival, "play.example.com"));
          assert.strictEqual(claimed, "Conflict", "it still holds its hostname");
          const panel = yield* refusal(
            domains.setPanelHostname(scene.admin, { hostname: "play.example.com" }),
          );
          assert.strictEqual(panel, "Conflict");

          yield* fake.zone("example.com", "active");
          // The integration is saved with another token while Cloudflare answers for this one.
          const integrations = yield* Integrations;
          yield* fake.before(
            "findZone",
            Effect.orDie(
              integrations.update(scene.admin, scene.org, second.id, {
                revision: second.revision,
                name: "Changed meanwhile",
              }),
            ),
          );
          const raced = yield* Effect.flip(move);
          assert.strictEqual(raced._tag, "Conflict");
          const moved = yield* move;
          assert.strictEqual(moved.dnsIntegrationId, second.id);
        },
        {
          zones: [{ name: "example.com", tokens: [TOKEN, OTHER_TOKEN] }],
        },
      ),
    );

    it.effect(
      "moves a direct domain that still waits for its zone to one that is not active either",
      onNode(
        function* (scene) {
          const domains = yield* Domains;
          const first = yield* cloudflare(scene);
          const second = yield* alternate(scene);
          const game = yield* gameUnit(scene);
          const name = yield* direct(scene, game, "play.example.com", first.id);
          assert.strictEqual(name.dns.state, "failed");
          const moved = yield* domains.update(scene.admin, game.unit.id, name.id, {
            dnsIntegrationId: second.id,
          });
          assert.strictEqual(moved.dnsIntegrationId, second.id);
        },
        {
          zones: [{ name: "example.com", tokens: [TOKEN, OTHER_TOKEN], status: "pending" }],
        },
      ),
    );

    it.effect(
      "reports nothing from a pass that wrote at the integration a domain left",
      onNode(
        function* (scene) {
          const domains = yield* Domains;
          const fake = yield* control;
          const first = yield* cloudflare(scene);
          const second = yield* alternate(scene);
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
        },
        {
          zones: [{ name: "example.com", tokens: [TOKEN, OTHER_TOKEN] }],
        },
      ),
    );

    it.effect(
      "keeps its TXT records beside other TXT records at the same name",
      onNode(function* (scene) {
        const domains = yield* Domains;
        const fake = yield* control;
        const foreign = yield* fake.seed("example.com", {
          type: "TXT",
          name: "_alloco-verify.example.com",
          content: '"v=spf1 -all"',
          proxied: false,
        });
        const integration = yield* cloudflare(scene);
        const web = yield* TestCatalog.httpUnit(scene.admin, scene.org);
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
    );

    it.effect(
      "creates nothing for a claim released while its pass looked it up",
      onNode(
        function* (scene) {
          const domains = yield* Domains;
          const integrations = yield* Integrations;
          const fake = yield* control;
          const integration = yield* cloudflare(scene);
          const web = yield* TestCatalog.httpUnit(scene.admin, scene.org);
          const domain = yield* provision(scene, web, integration.id);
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
        },
        {
          zones: [
            { name: "example.com", tokens: [TOKEN] },
            { name: "example.org", tokens: [OTHER_TOKEN] },
          ],
        },
      ),
    );

    it.effect(
      "runs one pass per burst of commits, asking Cloudflare once for what several records need",
      onNode(function* (scene) {
        const domains = yield* Domains;
        const fake = yield* control;
        const integration = yield* cloudflare(scene);
        const web = yield* TestCatalog.httpUnit(scene.admin, scene.org);
        const settle = TestClock.adjust("2 seconds");
        yield* settle;
        yield* fake.down(true);
        const before = yield* fake.calls;
        const domain = yield* provision(scene, web, integration.id);
        yield* settle;
        const burst = yield* fake.calls;
        assert.strictEqual(burst - before, 2, "the pass, and the claim's own check of its zone");
        const [failed] = yield* listOf(scene, web.unit.id);
        assert.strictEqual(failed?.dns?.state, "failed");

        yield* fake.down(false);
        for (const proxied of [true, false, true]) {
          yield* domains.update(scene.admin, web.unit.id, domain.id, { proxied });
          yield* TestClock.adjust("100 millis");
        }
        yield* settle;
        const writes = yield* fake.writes;
        assert.deepStrictEqual(writes, ["createRecord new", "createRecord new"]);
        yield* expectLines([
          `A www.example.com ${NODE_IP} proxied`,
          `TXT _alloco-verify.www.example.com "${domain.verification.value}"`,
        ]);
      }),
    );

    it.effect(
      "a restored database leaves newer records of the same installation alone",
      onNode(function* (scene) {
        const fake = yield* control;
        yield* cloudflare(scene);
        const installation = yield* installationId;
        const newer = yield* Ids.make("dnr");
        yield* fake.seed("example.com", {
          type: "A",
          name: "new.example.com",
          content: NODE_IP,
          proxied: false,
          comment: `alloco ${installation} ${newer}`,
        });
        yield* expectUntracked;
        yield* reconcile;
        yield* expectLines([`A new.example.com ${NODE_IP}`]);
      }),
    );

    it.effect.each(["release", "re-add", "remove integration"] as const)(
      "handles an unanswered create on %s",
      (action) =>
        onNode(function* (scene) {
          const domains = yield* Domains;
          const fake = yield* control;
          const integration = yield* cloudflare(scene);
          const game = yield* gameUnit(scene);
          const name = "play.example.com";
          yield* fake.failNext("createRecord");
          const claim = yield* direct(scene, game, name, integration.id);
          yield* reconcile;
          const rows = yield* tracked;
          yield* domains.release(scene.admin, game.unit.id, claim.id);
          yield* reconcile;
          const left = yield* tracked;
          assert.deepStrictEqual(left, rows);
          const installation = yield* installationId;
          yield* fake.seed("example.com", {
            type: "A",
            name,
            content: NODE_IP,
            proxied: false,
            comment: `alloco ${installation} ${String(rows[0]?.[0])}`,
          });
          if (action === "remove integration") {
            const remove = (yield* Integrations).delete(scene.admin, scene.org, integration.id);
            yield* fake.after("listRecords", Effect.orDie(remove));
            yield* reconcile;
            yield* expectLines([`A ${name} ${NODE_IP}`]);
            return yield* expectUntracked;
          }
          if (action === "release") {
            yield* reconcile;
            yield* expectLines([]);
            return yield* expectUntracked;
          }
          yield* direct(scene, game, name, integration.id);
          yield* TestClock.adjust("2 seconds");
          const [listed] = yield* listOf(scene, game.unit.id);
          assert.strictEqual(listed?.dns?.state, "synced");
          yield* expectLines([`A ${name} ${NODE_IP}`]);
        })(),
    );

    it.effect(
      "upgrades old comments in place and releases tracked records with either marker",
      onNode(function* (scene) {
        const domains = yield* Domains;
        const fake = yield* control;
        const integration = yield* cloudflare(scene);
        const web = yield* TestCatalog.httpUnit(scene.admin, scene.org);
        const domain = yield* provision(scene, web, integration.id);
        yield* reconcile;
        const before = yield* zone;
        const rows = yield* tracked;
        for (const [row, id] of rows)
          yield* fake.edit(String(id), { comment: `alloco ${String(row)}` });
        yield* reconcile;
        const upgraded = yield* zone;
        assert.deepStrictEqual(upgraded, before);
        const [legacy] = rows;
        if (legacy === undefined) return assert.fail("expected a tracked record");
        yield* fake.edit(String(legacy[1]), { comment: `alloco ${String(legacy[0])}` });
        yield* domains.release(scene.admin, web.unit.id, domain.id);
        yield* reconcile;
        yield* expectLines([]);
        yield* expectUntracked;
      }),
    );

    it.effect(
      "syncs the other project's claim on release without a full check",
      onNode(function* (scene) {
        const domains = yield* Domains;
        const integration = yield* cloudflare(scene);
        const first = yield* TestCatalog.httpUnit(scene.admin, scene.org);
        const second = yield* TestCatalog.httpUnit(scene.admin, scene.org, "second");
        const claim = yield* provision(scene, first, integration.id);
        yield* reconcile;
        yield* provision(scene, second, integration.id);
        yield* reconcile;
        const [blocked] = yield* listOf(scene, second.unit.id);
        assert.include(blocked?.dns?.detail, "Another domain on this node already holds");
        yield* TestClock.adjust("1 minute");
        yield* domains.release(scene.admin, first.unit.id, claim.id);
        yield* TestClock.adjust("3 seconds");
        const [released] = yield* listOf(scene, second.unit.id);
        assert.strictEqual(released?.dns?.state, "synced");
      }),
    );

    it.effect(
      "reports edited comments without duplicating matching content or deleting it on release",
      onNode(function* (scene) {
        const domains = yield* Domains;
        const fake = yield* control;
        const integration = yield* cloudflare(scene);
        const web = yield* TestCatalog.httpUnit(scene.admin, scene.org);
        const domain = yield* provision(scene, web, integration.id);
        yield* reconcile;
        const rows = yield* tracked;
        for (const record of yield* zone)
          yield* fake.edit(record.id, {
            comment: record.line.startsWith("A ") ? null : "managed by hand",
          });
        const edited = yield* zone;
        yield* reconcile;
        const [listed] = yield* listOf(scene, web.unit.id);
        assert.strictEqual(listed?.dns?.state, "conflict");
        yield* TestClock.adjust("2 minutes");
        yield* (yield* DnsRecords).wake;
        yield* TestClock.adjust("2 seconds");
        const [woken] = yield* listOf(scene, web.unit.id);
        assert.deepStrictEqual(woken?.dns, listed?.dns);
        const held = yield* tracked;
        assert.deepStrictEqual(held, rows);
        yield* domains.release(scene.admin, web.unit.id, domain.id);
        yield* reconcile;
        const left = yield* zone;
        assert.deepStrictEqual(left, edited);
        yield* expectUntracked;
      }),
    );

    it.effect(
      "adopts only a marker naming this installation and row",
      onNode(function* (scene) {
        const fake = yield* control;
        const integration = yield* cloudflare(scene);
        const game = yield* gameUnit(scene);
        yield* fake.failNext("createRecord");
        yield* direct(scene, game, "play.example.com", integration.id);
        yield* reconcile;
        const row = String((yield* tracked)[0]?.[0]);
        const record = (comment: string) =>
          fake.seed("example.com", {
            type: "A",
            name: "play.example.com",
            content: NODE_IP,
            proxied: false,
            comment,
          });
        // Another node on the zone whose counter made the same row ID.
        const theirs = yield* record(`alloco ins_${"1".repeat(26)} ${row}`);
        yield* reconcile;
        const [refused] = yield* listOf(scene, game.unit.id);
        assert.strictEqual(refused?.dns?.state, "conflict");
        yield* fake.drop(theirs);
        const legacy = yield* record(`alloco ${row}`);
        yield* reconcile;
        const notOurs = yield* tracked;
        assert.isNull(notOurs[0]?.[1]);
        yield* fake.drop(legacy);
        const installation = yield* installationId;
        const ours = yield* record(`alloco ${installation} ${row}`);
        yield* reconcile;
        assert.deepStrictEqual(
          Arr.map(yield* tracked, ([, adopted]) => adopted),
          [ours],
        );
        const writes = yield* fake.writes;
        assert.isFalse(writes.some((write) => write.startsWith("createRecord")));
        const [listed] = yield* listOf(scene, game.unit.id);
        assert.strictEqual(listed?.dns?.state, "synced");
      }),
    );

    it.effect(
      "stores the id of a record it adopts before changing it",
      onNode(function* (scene) {
        const domains = yield* Domains;
        const fake = yield* control;
        const readDb = yield* ReadDb;
        const integration = yield* cloudflare(scene);
        const web = yield* TestCatalog.httpUnit(scene.admin, scene.org);
        yield* fake.failNext("createRecord", { applied: true });
        const domain = yield* provision(scene, web, integration.id);
        yield* reconcile;
        const [made] = yield* zone;
        let storedFirst: boolean | undefined;
        yield* fake.before(
          "updateRecord",
          Effect.map(tracked.pipe(Effect.provideService(ReadDb, readDb), Effect.orDie), (rows) => {
            storedFirst = rows.some(([, record]) => record === made?.id);
          }),
        );
        yield* domains.update(scene.admin, web.unit.id, domain.id, { proxied: true });
        yield* reconcile;
        assert.isTrue(storedFirst, "the id was stored before the record was updated");
        yield* expectLines([
          `A www.example.com ${NODE_IP} proxied`,
          `TXT _alloco-verify.www.example.com "${domain.verification.value}"`,
        ]);
      }),
    );

    it.effect(
      "retires only a record of the row's exact type, name and marker",
      onNode(function* (scene) {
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
        yield* TestClock.adjust("1 day");
        yield* reconcile;
        yield* expectUntracked;
      }),
    );
  });

  describe("domains/Domains direct", () => {
    it.effect(
      "picks the kind from the port and refuses what a TCP or UDP port cannot take",
      onNode(function* (scene) {
        const domains = yield* Domains;
        const units = yield* Units;
        const integration = yield* cloudflare(scene);
        const other = yield* cloudflare(scene, scene.org, "example.org");
        const game = yield* gameUnit(scene, scene.org, true);
        const hidden = yield* units.addPort(scene.admin, game.unit.id, {
          containerPort: 7777,
          protocol: "udp",
        });
        const claim = (input: Partial<Gateway.DomainClaim>) =>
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
            update({ primary: true, proxied: true }),
          ],
          { concurrency: 1 },
        );
        assert.deepStrictEqual(updates, [
          "Invalid",
          "Invalid",
          "Invalid",
          "Invalid",
          "Invalid",
          "Invalid",
        ]);
      }),
    );

    it.effect(
      "holds a direct domain's hostname alone, against either kind and the panel",
      onNode(function* (scene) {
        const domains = yield* Domains;
        const integration = yield* cloudflare(scene);
        const web = yield* TestCatalog.httpUnit(scene.admin, scene.org);
        const game = yield* gameUnit(scene);
        const name = (hostname: string) => direct(scene, game, hostname, integration.id);
        const www = yield* TestCatalog.claim(scene, web, "www.example.com");
        TestCatalog.pointHere(scene, www);
        const served = yield* domains.checkDns(www.id);
        assert.strictEqual(served, "active");
        yield* TestCatalog.claim(scene, web, "play.example.com");
        const held = yield* name("play.example.com");
        assert.deepStrictEqual(held.dns, { state: "pending", detail: null });
        const left = yield* listOf(scene, web.unit.id);
        assert.deepStrictEqual(
          Arr.map(left, (domain) => domain.id),
          [www.id],
          "only a verified claim survives",
        );
        yield* domains.setPanelHostname(scene.admin, { hostname: "panel.example.com" });
        const refused = yield* Effect.all(
          [
            refusal(name("www.example.com")),
            refusal(name("play.example.com")),
            refusal(name("panel.example.com")),
            refusal(TestCatalog.claim(scene, web, "play.example.com")),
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
    );

    it.effect(
      "keeps another project's direct domain and verified wildcard out of each other",
      onNode(function* (scene) {
        const domains = yield* Domains;
        const integration = yield* cloudflare(scene);
        const web = yield* TestCatalog.httpUnit(scene.admin, scene.org);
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
        const wildcard = TestCatalog.claim(scene, web, "*.example.com", {
          dnsIntegrationId: integration.id,
        });

        yield* wildcard;
        const early = yield* direct(scene, game, "early.example.com", integration.id);
        const waited = yield* listOf(scene, web.unit.id);
        assert.deepStrictEqual(waited, [], "the direct domain holds its name: the wildcard goes");
        const kept = yield* listOf(scene, game.unit.id);
        assert.deepStrictEqual(
          Arr.map(kept, (domain) => domain.id),
          [early.id],
        );
        const overEarly = yield* conflict(wildcard);
        assert.strictEqual(
          overEarly,
          "hostname_taken: *.example.com overlaps early.example.com in another project. Choose a different domain.",
        );

        yield* domains.release(scene.admin, game.unit.id, early.id);
        const zone = yield* wildcard;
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
      }),
    );

    it.effect(
      "names another project's domain an overlap refuses only to whoever sees that project",
      onNode(function* (scene) {
        const domains = yield* Domains;
        const game = yield* gameUnit(scene);
        yield* direct(scene, game, "early.example.com", (yield* cloudflare(scene)).id);
        const beta = yield* TestCatalog.otherOrg(scene, "beta");
        const lena = yield* join(
          scene.admin,
          "lena",
          Access.orgScope(beta.id),
          Access.OWNER_ROLE_ID,
        );
        const theirs = yield* cloudflare(scene, beta.id, "example.com", OTHER_TOKEN, "Theirs");
        const web = yield* TestCatalog.httpUnit(lena.principal, beta.id);
        const refused = yield* Effect.flip(
          domains.claim(lena.principal, web.unit.id, {
            portId: web.port.id,
            hostname: "*.example.com",
            dnsIntegrationId: theirs.id,
          }),
        );
        assert.include(refused, {
          _tag: "Conflict",
          code: "hostname_taken",
          detail:
            "*.example.com overlaps a domain held elsewhere on this node. Choose a different domain.",
        });
      }),
    );

    it.effect(
      "lets one project hold a wildcard and a direct domain under it, either way",
      onNode(function* (scene) {
        const domains = yield* Domains;
        const integration = yield* cloudflare(scene);
        const game = yield* gameUnit(scene, scene.org, true);
        const http = game.http ?? assert.fail("the game unit has an HTTP port");
        yield* direct(scene, game, "play.example.com", integration.id);
        // Domains list in the order they were claimed.
        yield* TestClock.adjust("1 millis");
        const { domain: zone } = yield* domains.claim(scene.admin, game.unit.id, {
          portId: http.id,
          hostname: "*.example.com",
          dnsIntegrationId: integration.id,
        });
        TestCatalog.pointHere(scene, zone);
        const active = yield* domains.checkDns(zone.id);
        assert.strictEqual(active, "active");
        yield* TestClock.adjust("1 millis");
        yield* direct(scene, game, "mc.example.com", integration.id);
        const held = yield* listOf(scene, game.unit.id);
        assert.deepStrictEqual(
          Arr.map(held, (domain) => `${domain.kind} ${domain.hostname}`),
          ["direct play.example.com", "http *.example.com", "direct mc.example.com"],
        );
      }),
    );

    it.effect(
      "refuses, in the database itself, a second holder of a hostname or a wrong kind",
      onNode(function* (scene) {
        const integration = yield* cloudflare(scene);
        const game = yield* gameUnit(scene, scene.org, true);
        const http = game.http ?? assert.fail("the game unit has an HTTP port");
        const www = yield* TestCatalog.claim(scene, { ...game, port: http }, "www.example.com");
        TestCatalog.pointHere(scene, www);
        yield* (yield* Domains).checkDns(www.id);
        const attempt = <E>(change: Effect.Effect<unknown, E, WriteSql>) =>
          TestStore.write(change).pipe(
            Effect.as("stored"),
            Effect.catchCause(() => Effect.succeed("refused")),
          );
        const insert = Effect.fnUntraced(function* (
          port: Ids.PortId,
          hostname: string,
          heldAt: number | null,
        ) {
          const id = yield* Ids.make("dom");
          const { id: through } = integration;
          return yield* attempt(
            WriteSql.use(
              (sql) => sql`
                INSERT INTO domain_claim
                  (id, port_id, kind, hostname, dns_integration_id, dns_provision, dns_state,
                    held_at, created_at, updated_at)
                VALUES (${id}, ${port}, 'direct', ${hostname}, ${through}, 1, 'pending',
                  ${heldAt}, 0, 0)
              `,
            ),
          );
        });
        const flag = (port: Ids.PortId, value: 0 | 1) =>
          attempt(
            WriteSql.use((sql) => sql`UPDATE unit_port SET http = ${value} WHERE id = ${port}`),
          );
        const hold = WriteSql.use(
          (sql) => sql`UPDATE domain_claim SET held_at = 1 WHERE id = ${www.id}`,
        );
        const outcomes = yield* Effect.all(
          {
            secondHolder: insert(game.port.id, "www.example.com", 1),
            directOnHttp: insert(http.id, "web.example.com", null),
            waitingBesideHolder: insert(game.port.id, "www.example.com", null),
            free: insert(game.port.id, "game.example.com", 1),
            httpHeldByItsZone: attempt(hold),
            httpUnderDirect: flag(game.port.id, 1),
            directUnderHttp: flag(http.id, 0),
          },
          { concurrency: 1 },
        );
        assert.deepStrictEqual(outcomes, {
          secondHolder: "refused",
          directOnHttp: "refused",
          waitingBesideHolder: "stored",
          free: "stored",
          httpHeldByItsZone: "refused",
          httpUnderDirect: "refused",
          directUnderHttp: "refused",
        });
      }),
    );

    it.effect(
      "makes a direct domain primary among both kinds, moving no route and no record",
      onNode(function* (scene) {
        const domains = yield* Domains;
        const integration = yield* cloudflare(scene);
        const game = yield* gameUnit(scene, scene.org, true);
        const unit = game.unit.id;
        const primaries = primariesOf(scene, unit);
        const play = yield* direct(scene, game, "play.example.com", integration.id);
        assert.isTrue(play.primary, "by default, as the server's only domain");
        yield* TestClock.adjust("1 second");
        const www = yield* domains.claim(scene.admin, unit, {
          portId: game.http?.id ?? game.port.id,
          hostname: "www.example.com",
        });
        assert.deepStrictEqual(www.primary, {
          before: "play.example.com",
          after: "www.example.com",
          changed: true,
        });
        yield* TestClock.adjust("1 second");
        const mc = yield* direct(scene, game, "mc.example.com", integration.id);
        assert.deepStrictEqual(yield* primaries, ["www.example.com"]);
        yield* reconcile;
        const gatewayRevision = select`SELECT gateway_revision FROM installation`;
        const before = { gateway: yield* gatewayRevision, zone: yield* zone };

        const live = yield* (yield* EventBus).subscribe({});
        const made = yield* domains.update(scene.admin, unit, mc.id, { primary: true });
        assert.strictEqual(made.kind, "direct");
        assert.isTrue(made.primary);
        assert.deepStrictEqual(made.dns, { state: "synced", detail: null });
        assert.deepStrictEqual(yield* primaries, ["mc.example.com"]);
        const announcedIds = Arr.filterMap(yield* Queue.takeAll(live), (signal) =>
          signal._tag === "event" ? Result.succeed(signal.event.resourceId) : Result.failVoid,
        );
        assert.deepStrictEqual(
          announcedIds,
          [mc.id, www.domain.id, unit],
          "both domains and the server, whose next start reads another ALLOCO_DOMAIN",
        );
        yield* reconcile;
        assert.deepStrictEqual(
          { gateway: yield* gatewayRevision, zone: yield* zone },
          before,
          "a primary domain is a template input only",
        );

        yield* domains.update(scene.admin, unit, www.domain.id, { primary: true });
        assert.deepStrictEqual(yield* primaries, ["www.example.com"]);
        yield* domains.update(scene.admin, unit, mc.id, { primary: true });
        const released = yield* domains.release(scene.admin, unit, mc.id);
        assert.deepStrictEqual(
          released,
          { before: "mc.example.com", after: "www.example.com", changed: true },
          "back to the earliest http domain, though a direct one is left",
        );
        yield* domains.release(scene.admin, unit, www.domain.id);
        assert.deepStrictEqual(yield* primaries, [play.hostname]);

        // Chosen while it was primary by default, it stays so beside a later http one.
        yield* domains.update(scene.admin, unit, play.id, { primary: true });
        const later = yield* domains.claim(scene.admin, unit, {
          portId: game.http?.id ?? game.port.id,
          hostname: "www.example.com",
        });
        assert.isFalse(later.primary.changed);
      }),
    );
  });
});
