import { Access, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as TestStore from "#store/TestStore.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import { answers, bodyAs, elsewhere, inviteBob, makeVolume, signIn, withSeed } from "./TestHttp.ts";

const Body = Schema.Record(Schema.String, Schema.Unknown);
const decodeBody = Schema.decodeUnknownEffect(Body);
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Body));

/** Each bulk read, the read of one it stands for, and how to find that one in its answer. */
const READS = [
  {
    bulk: "/api/fleets?orgIds=",
    one: (id: string) => `/api/orgs/${id}/fleet`,
    rows: "fleets",
    key: "organisationId",
    ids: "orgs",
  },
  {
    bulk: "/api/roles?homes=",
    one: (id: string) => (id === "node" ? "/api/node/roles" : `/api/orgs/${id}/roles`),
    rows: "homes",
    key: "home",
    ids: "homes",
  },
  {
    bulk: "/api/integrations?orgIds=",
    one: (id: string) => `/api/orgs/${id}/integrations`,
    rows: "organisations",
    key: "organisationId",
    ids: "orgs",
  },
  {
    bulk: "/api/usages?orgIds=",
    one: (id: string) => `/api/orgs/${id}/usage`,
    rows: "usages",
    key: "organisationId",
    ids: "orgs",
    within: "usage",
  },
  {
    bulk: "/api/ports?projectIds=",
    one: (id: string) => `/api/projects/${id}/ports`,
    rows: "projects",
    key: "projectId",
    ids: "projects",
  },
  {
    bulk: "/api/volumes?projectIds=",
    one: (id: string) => `/api/projects/${id}/volumes`,
    rows: "projects",
    key: "projectId",
    ids: "projects",
  },
  {
    bulk: "/api/volume-usages?volumeIds=",
    one: (id: string) => `/api/volumes/${id}/usage`,
    rows: "usages",
    key: "volumeId",
    ids: "volumes",
    within: "usage",
  },
] as const;

layer(TestStore.platform, { buildPerTest: true })("bulk reads", (it) => {
  it.effect(
    "decide many checks as each alone",
    withSeed(function* ({ send, cookie, project, first, second }, { org }) {
      const other = yield* elsewhere(send, cookie);
      const volume = yield* makeVolume(send, cookie, project.id, "world");
      const theirs = yield* makeVolume(send, cookie, other.project.id, "far");
      yield* TestLifecycle.desire(first.id);
      yield* TestLifecycle.mount(first.id, volume.id, "/data");
      const gone = { unit: yield* Ids.make("unt"), volume: yield* Ids.make("vol") };
      const checks = [
        ...[first.id, second.id, other.unit.id, gone.unit].flatMap((unit) => [
          { action: "power.read", targets: { unit } },
          { action: "console.exec", targets: { unit } },
          { action: "network.write", targets: { scope: `unit:${unit}` } },
        ]),
        ...[volume.id, theirs.id, gone.volume].flatMap((id) => [
          { action: "volume.read", targets: { volume: id } },
          { action: "volume.setBackupPolicy", targets: { volume: id } },
        ]),
        ...[org, other.org.id].map((id) => ({ action: "org.setBudget", targets: { org: id } })),
        { action: "unit.custom", targets: { project: project.id } },
        { action: "member.list", targets: { scope: "node" } },
        { action: "power.read", targets: { unit: first.id, project: other.project.id } },
      ];
      yield* inviteBob(send, cookie, Access.unitScope(first.id), Access.OPERATOR_ROLE_ID);
      yield* inviteBob(send, cookie, Access.orgScope(org), Access.OWNER_ROLE_ID, "olga");
      const allowed: Array<number> = [];
      for (const who of [cookie, yield* signIn(send, "bob"), yield* signIn(send, "olga")]) {
        const decide = (asked: typeof checks) =>
          send.post("/api/checks", who, { checks: asked }).pipe(
            bodyAs(Access.CheckResult),
            Effect.map(({ decisions }) => decisions),
          );
        const together = yield* decide(checks);
        const alone = yield* Effect.forEach(checks, (check) => decide([check]), { concurrency: 1 });
        assert.deepStrictEqual(together, alone.flat());
        allowed.push(together.filter(({ status }) => status === "allow").length);
      }
      const [admin = 0, bob = 0, olga = 0] = allowed;
      assert.isTrue(admin > olga && olga > bob && bob > 0, allowed.join(" "));
    }),
  );

  it.effect(
    "answer what each read of one does, and leave out what it refuses",
    withSeed(function* ({ send, cookie, project, first }, { org }) {
      const other = yield* elsewhere(send, cookie);
      const volume = yield* makeVolume(send, cookie, project.id, "world");
      const theirs = yield* makeVolume(send, cookie, other.project.id, "far");
      for (const unit of [first, other.unit]) {
        const port = { containerPort: 9090, protocol: "tcp", http: true };
        yield* answers(send.post(`/api/units/${unit.id}/ports`, cookie, port), 201);
      }
      const gone = {
        org: yield* Ids.make("org"),
        project: yield* Ids.make("prj"),
        volume: yield* Ids.make("vol"),
      };
      const ids = {
        orgs: [org, other.org.id, gone.org],
        homes: ["node", org, other.org.id, gone.org],
        projects: [project.id, other.project.id, gone.project],
        volumes: [volume.id, theirs.id, gone.volume],
      };
      yield* inviteBob(send, cookie, Access.unitScope(first.id));
      yield* inviteBob(send, cookie, Access.orgScope(org), Access.VIEWER_ROLE_ID, "vera");
      const callers = [cookie, yield* signIn(send, "bob"), yield* signIn(send, "vera")];

      const matching = Effect.fnUntraced(function* (who: string, read: (typeof READS)[number]) {
        const asked = ids[read.ids];
        const alone = yield* Effect.forEach(asked, (id) => send.get(read.one(id), who), {
          concurrency: 1,
        });
        const expected: Array<typeof Body.Type> = [];
        for (const [index, id] of asked.entries()) {
          const sent = alone[index];
          if (sent?.status !== 200) continue;
          const { cursor: _cursor, ...body } = yield* decodeBody(sent.json);
          expected.push(
            "within" in read ? yield* decodeBody(body[read.within]) : { [read.key]: id, ...body },
          );
        }
        const together = yield* send.get(`${read.bulk}${asked.join(",")}`, who).pipe(bodyAs(Body));
        const rows = yield* decodeRows(together[read.rows]);
        const order = asked.map(String);
        const byKey = (list: typeof rows) =>
          list.toSorted(
            (a, b) => order.indexOf(String(a[read.key])) - order.indexOf(String(b[read.key])),
          );
        assert.deepStrictEqual(byKey(rows), expected, read.bulk);
        return rows.length;
      });
      const answered = yield* Effect.forEach(
        callers,
        (who) => Effect.forEach(READS, (read) => matching(who, read), { concurrency: 1 }),
        { concurrency: 1 },
      );
      assert.deepStrictEqual(answered[0], [2, 3, 2, 2, 2, 2, 2], "an admin reads every one");
      assert.isTrue(Arr.every(answered.slice(1).flat(), (count) => count <= 1));
      assert.deepStrictEqual(answered[2], [1, 1, 1, 1, 1, 1, 1], "a viewer reads their own");
    }),
  );
});
