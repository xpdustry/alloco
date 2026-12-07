import { Access, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import { SqlClient, type SqlError } from "effect/sql";

import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import { Authorizer } from "./Authorizer.ts";
import { Memberships } from "./Memberships.ts";
import { Organisations } from "./Organisations.ts";
import { Roles } from "./Roles.ts";
import { Shares } from "./Shares.ts";
import type { ActionTargets } from "./Targets.ts";
import * as TestAccess from "./TestAccess.ts";
import { Tokens } from "./Tokens.ts";
import * as Versions from "./Versions.ts";

/** Lena owns the organisation; her agent only views it, so every change it must ask her for. */
const scene = Effect.fn("scene")(function* ({ admin, org }: TestAccess.World) {
  const commits = yield* CommitCoordinator;
  const write = (
    statement: (
      sql: SqlClient.SqlClient,
    ) => Effect.Effect<unknown, SqlError.SqlError, SqlClient.SqlClient>,
  ) =>
    commits.commit(
      Effect.as(Effect.orDie(SqlClient.SqlClient.use(statement)), { result: undefined }),
    );
  const project = yield* TestAccess.project(org, "games");
  const unit = yield* TestAccess.unit(project, "paper");
  const volume = yield* TestAccess.volume(project, "maps", [unit]);
  const lena = yield* TestAccess.join(admin, "lena", Access.orgScope(org), Access.OWNER_ROLE_ID);
  const kim = yield* TestAccess.join(
    lena.principal,
    "kim",
    Access.orgScope(org),
    Access.VIEWER_ROLE_ID,
  );
  const role = yield* (yield* Roles).create(admin, org, {
    name: "Helper",
    levels: {
      console: "read",
      power: "read",
      data: "read",
      config: "read",
      network: "read",
      access: "read",
    },
  });
  const invite = yield* (yield* Memberships).createInvite(lena.principal, {
    scope: Access.projectScope(project),
    role: Access.VIEWER_ROLE_ID,
  });
  const other = yield* (yield* Organisations).create(admin, {
    name: "elsewhere",
    budget: TestAccess.BUDGET,
  });
  const share = yield* (yield* Shares).create(admin, {
    scope: Access.unitScope(unit),
    receivingOrgId: other.id,
  });
  const foreignProject = yield* TestAccess.project(other.id, "theirs");
  const foreignUnit = yield* TestAccess.unit(foreignProject, "their-paper");
  const backup = yield* Ids.make("bak");
  const backedUp = yield* TestAccess.volume(project, "backed-up", []);
  yield* write(
    (sql) => sql`
    INSERT INTO backups (id, project_id, volume_id, volume_name, destination_json, kind,
      object_key, state, size_bytes, sha256, created_at, finished_at)
    VALUES (${backup}, ${project}, ${backedUp}, 'backed-up', '{}', 'manual', 'key', 'done', 1, 'sum', 0, 0)
  `,
  );
  const build = yield* Ids.make("bld");
  const operation = yield* Ids.make("op");
  yield* write(
    (sql) => sql`
    INSERT INTO builds (id, project_id, repository, ref, operation_id, actor, created_at)
    VALUES (${build}, ${project}, 'https://example.test/repo', 'main', ${operation},
      'system', 0)
  `,
  );
  const agent = yield* TestAccess.agent(lena.principal, [
    { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
  ]);
  return {
    org,
    project,
    unit,
    volume,
    role: role.id,
    person: kim.person.id,
    membership: kim.membership.id,
    invite: invite.invite.id,
    share: share.id,
    backup,
    build,
    other: other.id,
    foreignUnit,
    lena: lena.principal,
    agent,
    write,
  };
});

type Scene = Effect.Success<ReturnType<typeof scene>>;

/** How an owner changes a row another way: each moves what an approval pinned of it. */
const touch = (scene: Scene, id: string) =>
  scene.write((sql) => {
    switch (id.slice(0, 3)) {
      case "org":
        return sql`UPDATE organisations SET revision = revision + 1 WHERE id = ${id}`;
      case "prj":
        return sql`UPDATE projects SET revision = revision + 1 WHERE id = ${id}`;
      case "unt":
        return sql`UPDATE units SET revision = revision + 1 WHERE id = ${id}`;
      case "vol":
        return sql`UPDATE volumes SET revision = revision + 1 WHERE id = ${id}`;
      case "rol":
        return sql`UPDATE roles SET revision = revision + 1 WHERE id = ${id}`;
      case "mem":
        return sql`UPDATE memberships SET role_id = CASE WHEN role_id = ${Access.OPERATOR_ROLE_ID} THEN ${Access.VIEWER_ROLE_ID} ELSE ${Access.OPERATOR_ROLE_ID} END WHERE id = ${id}`;
      case "inv":
        return sql`UPDATE invites SET withdrawn_at = 1 WHERE id = ${id}`;
      case "shr":
        return sql`UPDATE shares SET revoked_at = 1 WHERE id = ${id}`;
      case "bak":
        return sql`UPDATE backups SET state = 'deleting' WHERE id = ${id}`;
      case "bld":
        return sql`UPDATE builds SET outcome = 'failed', finished_at = 1 WHERE id = ${id}`;
      default:
        return Effect.die(`no way to change ${id}`);
    }
  });

/**
 * One approvable call: the targets it names, the one changed after it was allowed, and how the
 * spend is refused. A change that only ends the target leaves nothing to act on: not found.
 */
interface Case<A extends Access.Action> {
  readonly targets: (scene: Scene) => ActionTargets[A];
  readonly changed: (scene: Scene) => string;
  readonly refused?: "NotFound";
}

/** Why an action has no row: what is never asked for answers here instead. */
type NeverAsked = "read" | "person" | "node admin" | "member" | "never asks";

/** Every action: one that can ask its owner is a case, so a new action must say which it is. */
const CASES: { readonly [A in Access.Action]: Case<A> | NeverAsked } = {
  "node.settings.update": "node admin",
  "node.health.read": "node admin",
  "recipe.write": "node admin",
  "org.create": "node admin",
  "org.read": "member",
  "org.update": { targets: ({ org }) => ({ org }), changed: ({ org }) => org },
  "org.delete": "node admin",
  "org.setBudget": "node admin",
  "org.addPortRange": "node admin",
  "org.releasePortRange": "node admin",
  "org.setPortRanges": "node admin",
  "org.setRecipePolicy": "node admin",
  "role.list": "read",
  "role.create": { targets: ({ org }) => ({ org }), changed: ({ org }) => org },
  "role.update": {
    targets: ({ org, role }) => ({
      org,
      role,
      levels: {
        console: "read",
        power: "read",
        data: "read",
        config: "read",
        network: "read",
        access: "read",
      },
    }),
    changed: ({ role }) => role,
  },
  "role.delete": { targets: ({ org, role }) => ({ org, role }), changed: ({ role }) => role },
  "member.list": "read",
  "member.grant": {
    targets: ({ project, person }) => ({
      scope: Access.projectScope(project),
      role: Access.VIEWER_ROLE_ID,
      resource: person,
    }),
    changed: ({ project }) => project,
  },
  "member.update": {
    targets: ({ membership }) => ({ resource: membership, role: Access.VIEWER_ROLE_ID }),
    changed: ({ membership }) => membership,
  },
  "member.remove": {
    targets: ({ membership }) => ({ resource: membership }),
    changed: ({ membership }) => membership,
  },
  "invite.list": "read",
  "invite.create": {
    targets: ({ project }) => ({
      scope: Access.projectScope(project),
      role: Access.VIEWER_ROLE_ID,
    }),
    changed: ({ project }) => project,
  },
  "invite.withdraw": {
    targets: ({ invite }) => ({ resource: invite }),
    changed: ({ invite }) => invite,
    refused: "NotFound",
  },
  "invite.accept": "person",
  "session.revoke": "person",
  "token.list": "person",
  "token.mint": "never asks",
  "token.update": "person",
  "token.revoke": "person",
  "request.list": "person",
  "request.decide": "person",
  "share.list": "member",
  "share.create": {
    targets: ({ unit }) => ({ scope: Access.unitScope(unit) }),
    changed: ({ unit }) => unit,
  },
  "share.revoke": {
    targets: ({ share }) => ({ resource: share }),
    changed: ({ share }) => share,
    refused: "NotFound",
  },
  "project.create": { targets: ({ org }) => ({ org }), changed: ({ org }) => org },
  "project.update": { targets: ({ project }) => ({ project }), changed: ({ project }) => project },
  "project.delete": { targets: ({ project }) => ({ project }), changed: ({ project }) => project },
  "unit.create": { targets: ({ project }) => ({ project }), changed: ({ project }) => project },
  "unit.custom": { targets: ({ project }) => ({ project }), changed: ({ project }) => project },
  "unit.update": { targets: ({ unit }) => ({ unit }), changed: ({ unit }) => unit },
  "unit.delete": { targets: ({ unit }) => ({ unit }), changed: ({ unit }) => unit },
  "volume.create": { targets: ({ project }) => ({ project }), changed: ({ project }) => project },
  "volume.update": { targets: ({ volume }) => ({ volume }), changed: ({ volume }) => volume },
  "volume.setBackupPolicy": {
    targets: ({ volume }) => ({ volume }),
    changed: ({ volume }) => volume,
  },
  "volume.delete": { targets: ({ volume }) => ({ volume }), changed: ({ volume }) => volume },
  "volume.restore": { targets: ({ volume }) => ({ volume }), changed: ({ volume }) => volume },
  "backup.list": "read",
  "backup.create": {
    targets: ({ project }) => ({ scope: Access.projectScope(project) }),
    changed: ({ project }) => project,
  },
  "backup.delete": {
    targets: ({ project, backup }) => ({ scope: Access.projectScope(project), resource: backup }),
    changed: ({ backup }) => backup,
  },
  "backup.download": "read",
  "build.list": "read",
  "build.create": { targets: ({ project }) => ({ project }), changed: ({ project }) => project },
  "build.cancel": {
    targets: ({ project, build }) => ({ project, resource: build }),
    changed: ({ build }) => build,
  },
  "console.read": "read",
  "console.write": { targets: ({ unit }) => ({ unit }), changed: ({ unit }) => unit },
  "power.read": "read",
  "power.start": { targets: ({ unit }) => ({ unit }), changed: ({ unit }) => unit },
  "power.stop": { targets: ({ unit }) => ({ unit }), changed: ({ unit }) => unit },
  "power.restart": { targets: ({ unit }) => ({ unit }), changed: ({ unit }) => unit },
  "power.redeploy": { targets: ({ unit }) => ({ unit }), changed: ({ unit }) => unit },
  "power.update": { targets: ({ unit }) => ({ unit }), changed: ({ unit }) => unit },
  "power.startNew": { targets: ({ project }) => ({ project }), changed: ({ project }) => project },
  "files.read": "read",
  "files.write": { targets: ({ unit }) => ({ unit }), changed: ({ unit }) => unit },
  "files.saveAndRestart": { targets: ({ unit }) => ({ unit }), changed: ({ unit }) => unit },
  "config.read": "read",
  "config.write": {
    targets: ({ unit }) => ({ scope: Access.unitScope(unit) }),
    changed: ({ unit }) => unit,
  },
  "secret.reveal": "person",
  "network.read": "read",
  "network.write": {
    targets: ({ project }) => ({ scope: Access.projectScope(project) }),
    changed: ({ project }) => project,
  },
  "access.read": "read",
  "person.list": "node admin",
  "person.create": "node admin",
  "person.update": "node admin",
  "person.resetPassword": "node admin",
  "person.revokeSessions": "node admin",
  "system.read": "node admin",
  "system.update": "node admin",
  "systemBackup.create": "node admin",
  "systemBackup.delete": "node admin",
};

/** A row as the authorizer takes it: `CASES` checked each action's targets against its own. */
interface AnyCase {
  readonly action: Access.Action;
  readonly targets: (scene: Scene) => Access.Targets;
  readonly changed: (scene: Scene) => string;
  readonly refused?: "NotFound";
}

const ASKED: ReadonlyArray<AnyCase> = Record.toEntries(CASES).flatMap(([action, entry]) =>
  typeof entry === "string" ? [] : [{ action, ...entry }],
);

/** Runs `action` as the agent, under `approval` when given, counting the bodies that ran. */
const call = (
  scene: Scene,
  ran: Ref.Ref<number>,
  { action, targets }: AnyCase,
  approval?: Ids.RequestId,
) =>
  Authorizer.use((authorizer) =>
    authorizer.run(
      scene.agent,
      action,
      targets(scene),
      { note: "the call its owner allowed" },
      () =>
        Effect.as(
          Ref.update(ran, (count) => count + 1),
          { result: null },
        ),
      approval === undefined ? {} : { approval },
    ),
  );

const asked = (scene: Scene, ran: Ref.Ref<number>, row: AnyCase) =>
  Effect.flatMap(Effect.flip(call(scene, ran, row)), (error) =>
    error._tag === "ApprovalRequired" ? Effect.succeed(error.requestId) : Effect.die(error),
  );

const allowedOnce = (scene: Scene, ran: Ref.Ref<number>, row: AnyCase) =>
  Effect.tap(asked(scene, ran, row), (request) =>
    Tokens.use((tokens) => tokens.decide(scene.lena, request, "allow_once")),
  );

layer(TestStore.platform, { buildPerTest: true })("access/StaleApprovals", (it) => {
  it.effect("refuses every once-allowed action whose target changed since it asked", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const current = yield* scene(world);
        for (const row of ASKED) {
          const ran = yield* Ref.make(0);
          const request = yield* allowedOnce(current, ran, row);
          yield* touch(current, row.changed(current));
          const error = yield* Effect.flip(call(current, ran, row, request));
          assert.deepStrictEqual(
            [error._tag, "code" in error ? error.code : "none", yield* Ref.get(ran)],
            row.refused === undefined
              ? ["Conflict", "approval_stale", 0]
              : [row.refused, "none", 0],
            row.action,
          );
        }
      }),
    ),
  );

  it.effect("runs every once-allowed action once when nothing changed", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const current = yield* scene(world);
        for (const row of ASKED) {
          const ran = yield* Ref.make(0);
          const request = yield* allowedOnce(current, ran, row);
          yield* call(current, ran, row, request);
          const runs = yield* Ref.get(ran);
          assert.strictEqual(runs, 1, row.action);
        }
      }),
    ),
  );

  const start: AnyCase = {
    action: "power.start",
    targets: ({ unit }) => ({ unit }),
    changed: ({ unit }) => unit,
  };

  const spentAt = (request: Ids.RequestId) =>
    TestAccess.select`SELECT consumed_at FROM approval_requests WHERE id = ${request}`;

  it.effect("spends a once-allowed call once and refuses its second retry", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const current = yield* scene(world);
        const ran = yield* Ref.make(0);
        const request = yield* allowedOnce(current, ran, start);
        yield* call(current, ran, start, request);
        const again = yield* Effect.flip(call(current, ran, start, request));
        assert.deepStrictEqual(
          [again._tag, "reason" in again ? again.reason : "none", yield* Ref.get(ran)],
          ["Forbidden", "This approval was already used.", 1],
        );
      }),
    ),
  );

  it.effect("leaves a stale approval unspent", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const current = yield* scene(world);
        const ran = yield* Ref.make(0);
        const request = yield* allowedOnce(current, ran, start);
        yield* touch(current, current.unit);
        const error = yield* Effect.flip(call(current, ran, start, request));
        assert.deepStrictEqual(
          ["code" in error ? error.code : error._tag, yield* spentAt(request)],
          ["approval_stale", [[null]]],
        );
      }),
    ),
  );

  it.effect("refuses a once-allowed volume update after its volume was deleted, unspent", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const current = yield* scene(world);
        const ran = yield* Ref.make(0);
        const update: AnyCase = {
          action: "volume.update",
          targets: ({ volume }) => ({ volume }),
          changed: ({ volume }) => volume,
        };
        const request = yield* allowedOnce(current, ran, update);
        yield* current.write(
          (sql) => sql`UPDATE volumes SET deleted_at = 1 WHERE id = ${current.volume}`,
        );
        const error = yield* Effect.flip(call(current, ran, update, request));
        assert.deepStrictEqual(
          [error._tag, yield* Ref.get(ran), yield* spentAt(request)],
          ["NotFound", 0, [[null]]],
        );
      }),
    ),
  );

  it.effect("refuses a once-allowed backup deletion after its backup row was removed", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const current = yield* scene(world);
        const ran = yield* Ref.make(0);
        const remove: AnyCase = {
          action: "backup.delete",
          targets: ({ project, backup }) => ({
            scope: Access.projectScope(project),
            resource: backup,
          }),
          changed: ({ backup }) => backup,
        };
        const request = yield* allowedOnce(current, ran, remove);
        yield* current.write((sql) => sql`DELETE FROM backups WHERE id = ${current.backup}`);
        const error = yield* Effect.flip(call(current, ran, remove, request));
        assert.deepStrictEqual(
          ["code" in error ? error.code : error._tag, yield* Ref.get(ran)],
          ["approval_stale", 0],
        );
      }),
    ),
  );

  it.effect("starts a server that stopped since its start was allowed", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const current = yield* scene(world);
        const ran = yield* Ref.make(0);
        const request = yield* allowedOnce(current, ran, start);
        yield* current.write(
          (sql) => sql`
            UPDATE units SET wanted_state = 'stopped', observed_state = 'exited', observed_at = 1
            WHERE id = ${current.unit}`,
        );
        yield* call(current, ran, start, request);
        const runs = yield* Ref.get(ran);
        assert.strictEqual(runs, 1);
      }),
    ),
  );

  it.effect("ignores another organisation's ids in the payload", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const current = yield* scene(world);
        const authorizer = yield* Authorizer;
        const tokens = yield* Tokens;
        const ran = yield* Ref.make(0);
        const foreign = { org: current.other, unit: current.foreignUnit };
        const update = (approval?: Ids.RequestId) =>
          authorizer.run(
            current.agent,
            "unit.update",
            { unit: current.unit },
            { name: foreign.unit, notes: [Access.orgScope(foreign.org), foreign.org] },
            () =>
              Effect.as(
                Ref.update(ran, (count) => count + 1),
                { result: null },
              ),
            approval === undefined ? {} : { approval },
          );
        const request = yield* Effect.flatMap(Effect.flip(update()), (error) =>
          error._tag === "ApprovalRequired" ? Effect.succeed(error.requestId) : Effect.die(error),
        );
        yield* tokens.decide(current.lena, request, "allow_once");
        yield* touch(current, foreign.org);
        yield* touch(current, foreign.unit);
        yield* current.write(
          (sql) => sql`UPDATE units SET deleted_at = 1 WHERE id = ${foreign.unit}`,
        );
        yield* update(request);
        const runs = yield* Ref.get(ran);
        assert.strictEqual(runs, 1);
      }),
    ),
  );

  it.effect("reads every pinned table and column against the live schema", () =>
    TestAccess.world(() =>
      Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        const sampleIds = Object.keys(Versions.PINS).map((prefix) => `${prefix}_000000000000`);
        yield* commits.commit(Effect.map(Versions.read(sampleIds), (result) => ({ result })));
      }),
    ),
  );
});
