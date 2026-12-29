import { Access, type Events, Ids } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Str from "effect/String";

import * as KeyRing from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as AccessLayer from "./AccessLayer.ts";
import { Authenticator } from "./Authenticator.ts";
import type { Authorizer } from "./Authorizer.ts";
import type * as Credentials from "./Credentials.ts";
import { Memberships } from "./Memberships.ts";
import { Organisations } from "./Organisations.ts";
import { People } from "./People.ts";
import type { Principal } from "./PrincipalLoader.ts";
import { Roles } from "./Roles.ts";
import { Tokens } from "./Tokens.ts";

/** Minimum Argon2id cost (8 KiB, 1 pass) to keep test runs fast. */
export const CHEAP_PASSWORD_HASH: Credentials.PasswordHash = {
  memoryKiB: 8,
  passes: 1,
  parallelism: 1,
};

export const ALLOCO_PORT = 4180;

export const PASSWORD = Redacted.make("correct horse battery staple");

export const BUDGET = {
  cpuMillis: 8000,
  memoryMiB: 16_384,
  diskMiB: 102_400,
} satisfies Access.Budget;

export const held = (id: Ids.RoleId): ReadonlyArray<Access.Permission> =>
  Access.BUILT_IN_ROLES.find((role) => role.id === id)?.permissions ?? [];

const MANAGER: ReadonlyArray<Access.Permission> = [
  ...held(Access.OPERATOR_ROLE_ID),
  "members.manage",
  "roles.manage",
  "shares.manage",
];

export const setBudget = Effect.fn("TestAccess.setBudget")(function* (
  admin: Principal,
  org: Ids.OrgId,
  budget: Access.Budget,
) {
  const organisations = yield* Organisations;
  const { value: read } = yield* organisations.get(admin, org);
  return yield* organisations.setBudget(admin, org, { ...budget, revision: read.revision });
});

export const zone = (
  directory: string,
  onEvents: (events: ReadonlyArray<Events.SequencedEvent>) => Effect.Effect<void>,
) =>
  AccessLayer.layer({ passwordHash: CHEAP_PASSWORD_HASH, allocoPort: ALLOCO_PORT }).pipe(
    Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
    Layer.provideMerge(TestStore.database(directory, TestStore.recording(onEvents))),
    Layer.provideMerge(EventBus.layer()),
  );

export interface World {
  readonly admin: Principal;
  readonly org: Ids.OrgId;
  /** Published events formatted as `seq:type:resourceId` in publication order. */
  readonly published: Effect.Effect<ReadonlyArray<string>>;
}

export const bare = Effect.fn("TestAccess.bare")(function* <A, E, R>(
  test: (published: World["published"]) => Effect.Effect<A, E, R>,
) {
  const directory = yield* TestStore.dataDir;
  const events = yield* Ref.make<ReadonlyArray<string>>([]);
  const record = (batch: ReadonlyArray<Events.SequencedEvent>) =>
    Ref.update(events, (all) => [
      ...all,
      ...Arr.map(batch, ({ draft, eventSeq }) => `${eventSeq}:${draft.type}:${draft.resourceId}`),
    ]);
  return yield* test(Ref.get(events)).pipe(TestStore.boot(zone(directory, record)));
});

export const ADMIN = {
  username: "piper",
  password: PASSWORD,
  organisationName: "xpdustry",
  budget: BUDGET,
};

export const bootstrapped = Effect.gen(function* () {
  const authenticator = yield* Authenticator;
  const token = yield* authenticator.createBootstrapToken;
  const { organisationId } = yield* authenticator.bootstrap({ ...ADMIN, token });
  const session = yield* authenticator.login(ADMIN.username, ADMIN.password);
  return { admin: session.principal, org: organisationId };
});

export const world = <A, E, R>(test: (world: World) => Effect.Effect<A, E, R>) =>
  bare((published) => Effect.flatMap(bootstrapped, (seeded) => test({ ...seeded, published })));

export const NOWHERE = Str.repeat(26)("0");

export const refusal = <A, E extends { readonly _tag: string }, R>(call: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(call), (error) => error._tag);

export const since = (before: ReadonlyArray<string>, after: ReadonlyArray<string>) =>
  Arr.map(Arr.drop(after, before.length), (event) =>
    Arr.join(Arr.drop(Str.split(event, ":"), 1), ":"),
  );

/** Fails the test unless `call` answers `expected`. */
export const answers = <A, E, R>(call: Effect.Effect<A, E, R>, expected: unknown, why?: string) =>
  Effect.map(call, (actual) => assert.deepStrictEqual<unknown>(actual, expected, why));

/** Fails the test unless each of `calls` is refused with `expected`. */
export const refuses = Effect.fn("TestAccess.refuses")(function* (
  expected: string,
  ...calls: ReadonlyArray<Effect.Effect<unknown, { readonly _tag: string }, Authorizer>>
) {
  for (const [index, call] of calls.entries()) {
    const outcome = yield* Effect.match(call, {
      onFailure: (error) => error._tag,
      onSuccess: () => "allowed",
    });
    assert.strictEqual(outcome, expected, `call ${index + 1}`);
  }
});

/** The code of the conflict `call` meets. */
export const conflict = <A, E extends { readonly _tag: string }, R>(call: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(call), (error) => ("code" in error ? error.code : error._tag));

/** Keep history notifications in order without depending on random entry IDs. */
const accessChanges = (before: ReadonlyArray<string>, after: ReadonlyArray<string>) =>
  since(before, after).map((event) =>
    event.startsWith("history.appended:aud_") ? "history.appended" : event,
  );

/** The result of `call` and the access changes it publishes. */
export const publishes = Effect.fn("TestAccess.publishes")(function* <A, E, R>(
  { published }: World,
  call: Effect.Effect<A, E, R>,
) {
  const before = yield* published;
  const result = yield* call;
  const after = yield* published;
  return [result, accessChanges(before, after)] as const;
});

export const select = (strings: TemplateStringsArray, ...args: ReadonlyArray<unknown>) =>
  ReadDb.use((readDb) => readDb.read(ReadSql.use((sql) => sql(strings, ...args).values)));

export const project = Effect.fn("TestAccess.project")(function* (org: Ids.OrgId, name: string) {
  const id = yield* Ids.make("prj");
  yield* TestStore.write(
    WriteSql.use(
      (sql) => sql`
      INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
      VALUES (${id}, ${org}, ${name}, ${`subnet of ${id}`}, 0, 0)
    `,
    ),
  );
  return id;
});

export const unit = Effect.fn("TestAccess.unit")(function* (owner: Ids.ProjectId, name: string) {
  const id = yield* Ids.make("unt");
  yield* TestStore.write(
    WriteSql.use(
      (sql) => sql`
      INSERT INTO unit
        (id, project_id, name, kind, bridge_ip, limits_json, wanted_state, created_at, updated_at)
      VALUES (${id}, ${owner}, ${name}, 'game', ${`address of ${id}`}, '{}', 'stopped', 0, 0)
    `,
    ),
  );
  return id;
});

export const volume = Effect.fn("TestAccess.volume")(function* (
  owner: Ids.ProjectId,
  name: string,
  mounters: ReadonlyArray<Ids.UnitId>,
) {
  const id = yield* Ids.make("vol");
  yield* TestStore.write(
    WriteSql.use((sql) =>
      Effect.andThen(
        sql`
        INSERT INTO volume
          (id, project_id, name, cap_bytes, owner_uid, owner_gid, created_at, updated_at)
        VALUES (${id}, ${owner}, ${name}, 0, 1000, 1000, 0, 0)
      `,
        Effect.forEach(
          mounters,
          (mounter) => sql`
          INSERT INTO mount (unit_id, volume_id, target) VALUES (${mounter}, ${id}, '/data')
        `,
          { concurrency: 1, discard: true },
        ),
      ),
    ),
  );
  return id;
});

export const join = Effect.fn("TestAccess.join")(function* (
  inviter: Principal,
  username: string,
  scope: Access.Scope,
  role: Ids.RoleId,
) {
  const memberships = yield* Memberships;
  const authenticator = yield* Authenticator;
  const { code } = yield* memberships.createInvite(inviter, { scope, role });
  const membership = yield* memberships.acceptInvite(Redacted.make(code), {
    kind: "new",
    username,
    password: PASSWORD,
  });
  const session = yield* authenticator.login(username, PASSWORD);
  return { principal: session.principal, person: membership.person, membership };
});

/**
 * xpdustry with two projects and three servers, and beta beside it. Lena owns the games project,
 * Mia manages xpdustry's access and holds little else to hand out, Rook owns beta.
 */
export const community = Effect.fn("TestAccess.community")(function* ({ admin, org }: World) {
  const organisations = yield* Organisations;
  const roles = yield* Roles;
  const games = yield* project(org, "games");
  const web = yield* project(org, "web");
  const paper = yield* unit(games, "paper");
  const lobby = yield* unit(games, "lobby");
  const site = yield* unit(web, "site");
  const beta = yield* organisations.create(admin, { name: "beta", budget: BUDGET });
  const manager = yield* roles.create(admin, org, { name: "Manager", permissions: MANAGER });
  const lena = yield* join(admin, "lena", Access.projectScope(games), Access.OWNER_ROLE_ID);
  const mia = yield* join(admin, "mia", Access.orgScope(org), manager.id);
  const rook = yield* join(admin, "rook", Access.orgScope(beta.id), Access.OWNER_ROLE_ID);
  return {
    beta: beta.id,
    paper,
    lobby,
    site,
    onOrg: Access.orgScope(org),
    onBeta: Access.orgScope(beta.id),
    onGames: Access.projectScope(games),
    onWeb: Access.projectScope(web),
    onPaper: Access.unitScope(paper),
    onLobby: Access.unitScope(lobby),
    onSite: Access.unitScope(site),
    lena: lena.principal,
    lenaId: lena.person.id,
    lenaMembership: lena.membership.id,
    mia: mia.principal,
    miaId: mia.person.id,
    rook: rook.principal,
    rookId: rook.person.id,
  };
});

/** A person who holds `role` on the node alone, created and granted by `admin`, signed in. */
export const staff = Effect.fn("TestAccess.staff")(function* (
  admin: Principal,
  username: string,
  role: Ids.RoleId,
) {
  const users = yield* People;
  const memberships = yield* Memberships;
  const authenticator = yield* Authenticator;
  const created = yield* users.create(admin, { username, password: PASSWORD });
  const membership = yield* memberships.grant(admin, {
    person: created.id,
    scope: Access.NODE_SCOPE,
    role,
  });
  const session = yield* authenticator.login(username, PASSWORD);
  return { principal: session.principal, person: membership.person, membership };
});

export const agent = Effect.fn("TestAccess.agent")(function* (
  owner: Principal,
  grants: ReadonlyArray<Access.TokenGrant>,
) {
  const tokens = yield* Tokens;
  const { token } = yield* tokens.mint(owner, { expiresAt: null, name: "agent", grants });
  const principal: Principal = { kind: "token", id: token.id };
  return principal;
});
