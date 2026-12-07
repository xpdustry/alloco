import { Access, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Order from "effect/Order";
import * as Ref from "effect/Ref";
import { SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import { Authenticator } from "./Authenticator.ts";
import { type Authorized, Authorizer, type RunOptions } from "./Authorizer.ts";
import { Memberships } from "./Memberships.ts";
import { Organisations } from "./Organisations.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import { Roles } from "./Roles.ts";
import { Shares } from "./Shares.ts";
import type { ActionTargets } from "./Targets.ts";
import * as TestAccess from "./TestAccess.ts";
import { Tokens } from "./Tokens.ts";

type Restart = Authorized<"power.restart", ActionTargets["power.restart"]>;

/** A stand-in for a power operation: one History row per run, naming who ran it and under which approval. */
const recordRestart = Effect.fn("recordRestart")(function* (proof: Restart) {
  const sql = yield* SqlClient.SqlClient;
  const id = yield* Ids.make("aud");
  yield* sql`
    INSERT INTO history_entries (id, at, actor, verb, unit_id, request_id)
    VALUES (${id}, 0, ${PrincipalLoader.actorKey(proof.actor)}, 'restarted', ${proof.targets.unit},
      ${proof.requestId ?? null})
  `;
  return { result: proof.requestId ?? null };
});

const restart = Effect.fn("restart")(function* (
  principal: PrincipalLoader.Principal,
  unit: Ids.UnitId,
  options?: RunOptions,
  note = "now",
) {
  const authorizer = yield* Authorizer;
  return yield* authorizer.run(
    principal,
    "power.restart",
    { unit },
    { note },
    recordRestart,
    options,
  );
});

const restarts = Effect.map(
  TestAccess.select`SELECT actor, request_id FROM history_entries ORDER BY id`,
  Arr.map(([actor, request]) => `${String(actor)} under ${String(request)}`),
);

const requestStates = Effect.map(
  TestAccess.select`SELECT state FROM approval_requests ORDER BY id`,
  Arr.map(([state]) => state),
);

/** A retry under the request its owner allowed once. */
const once = (approval: Ids.RequestId): RunOptions => ({ approval });

/** The request a call was parked on: it must have failed `ApprovalRequired`. */
const askedBy = <A, E extends { readonly _tag: string }, R>(call: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.flip(call), (error) =>
    error._tag === "ApprovalRequired" && "requestId" in error
      ? Effect.succeed(Ids.RequestId.make(String(error.requestId)))
      : Effect.die(error),
  );

const refusalOf = TestAccess.refusal;

const MODERATOR: Access.Levels = {
  console: "write",
  power: "read",
  data: "read",
  config: "read",
  network: "read",
  access: "read",
};

const VIEWER_ON = (org: Ids.OrgId): ReadonlyArray<Access.TokenGrant> => [
  { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
];

/** Lena owns the organisation; her agent only views it, so anything more it must ask her for. */
const scene = Effect.fn("scene")(function* ({ admin, org }: TestAccess.World) {
  const games = yield* TestAccess.project(org, "games");
  const paper = yield* TestAccess.unit(games, "paper");
  const lobby = yield* TestAccess.unit(games, "lobby");
  const lena = yield* TestAccess.join(admin, "lena", Access.orgScope(org), Access.OWNER_ROLE_ID);
  const agent = yield* TestAccess.agent(lena.principal, VIEWER_ON(org));
  return { games, paper, lobby, lena: lena.principal, lenaMembership: lena.membership, agent };
});

layer(TestStore.platform, { buildPerTest: true })("access/Authorizer", (it) => {
  it.effect("asks the owner when the primary check allows and an additional check asks", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const { lena, paper, lobby } = yield* scene(world);
        const agent = yield* TestAccess.agent(lena, [
          ...VIEWER_ON(world.org),
          { scope: Access.unitScope(paper), roleId: Access.OPERATOR_ROLE_ID },
        ]);
        const authorizer = yield* Authorizer;
        const primary = { action: "power.restart" as const, targets: { unit: paper } };
        const secondary = { action: "power.restart" as const, targets: { unit: lobby } };
        const actual = yield* authorizer.evaluate(agent, [primary, secondary]);
        assert.deepStrictEqual(
          actual.decisions.map((decision) => decision.status),
          ["allow", "ask"],
        );
        const outcome = yield* Effect.result(
          authorizer.authorize(
            agent,
            primary.action,
            primary.targets,
            {},
            { additionalChecks: [secondary] },
          ),
        );
        assert.strictEqual(
          outcome._tag === "Failure" ? outcome.failure._tag : "Admitted",
          "ApprovalRequired",
        );
      }),
    ),
  );

  it.effect("types a proof to its action and targets, and offers no way to write one", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const { paper } = yield* scene(world);
        const restarted = (proof: Restart) => proof.targets.unit;
        const deleted = (proof: Authorized<"unit.delete", ActionTargets["unit.delete"]>) =>
          proof.targets.unit;
        const restored = (proof: Authorized<"power.restart", ActionTargets["volume.restore"]>) =>
          proof.targets.volume;

        // @ts-expect-error -- a proof has a brand only access/Authorizer.ts can write: no literal is one.
        const forged: Restart = {
          actor: { kind: "system", reason: "forged" },
          action: "power.restart",
          targets: { unit: paper },
        };
        const seen = yield* authorizer.run(
          world.admin,
          "power.restart",
          { unit: paper },
          {},
          (proof) => {
            // @ts-expect-error -- a proof for power.restart does not authorize unit.delete.
            const crossed = deleted(proof);
            // @ts-expect-error -- the same action on other targets is another proof.
            const moved = restored(proof);
            return Effect.succeed({ result: [restarted(proof), crossed, moved, proof.actor.kind] });
          },
        );
        const mistargeted = authorizer.run(
          world.admin,
          "power.restart",
          // @ts-expect-error -- power.restart is authorized on a unit, not on an organisation.
          { org: world.org },
          {},
          () => Effect.succeed({ result: undefined }),
        );
        const refused = yield* refusalOf(mistargeted);

        assert.deepStrictEqual<ReadonlyArray<unknown>>(seen, [paper, paper, undefined, "person"]);
        assert.strictEqual(forged.action, "power.restart");
        assert.strictEqual(refused, "NotFound", "a restart with no unit lands nowhere");
      }),
    ),
  );

  it.effect("lets a token act inside its grants", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const { lena, paper, games } = yield* scene(world);
        const operator = yield* TestAccess.agent(lena, [
          { scope: Access.projectScope(games), roleId: Access.OPERATOR_ROLE_ID },
        ]);
        const ran = yield* restart(operator, paper);
        const history = yield* restarts;
        const requests = yield* requestStates;
        assert.isNull(ran, "it ran under no approval");
        assert.deepStrictEqual(history, [`token:${operator.id} under null`]);
        assert.deepStrictEqual(requests, []);
      }),
    ),
  );

  it.effect("files a request and runs nothing when a token is beyond its grants", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const { agent, lena, paper } = yield* scene(world);
        const before = yield* world.published;
        const request = yield* askedBy(restart(agent, paper, { reason: "the lobby is stuck" }));
        const again = yield* askedBy(restart(agent, paper, once(request)));
        const history = yield* restarts;
        const published = yield* world.published;
        const { value: pending } = yield* tokens.requests(lena);

        assert.strictEqual(again, request, "a retry naming it still waits on the same request");
        assert.deepStrictEqual(history, []);
        assert.deepStrictEqual(
          Arr.map(pending, ({ action, id, reason, state, targets, tokenId }) => ({
            action,
            id,
            reason,
            state,
            targets,
            tokenId,
          })),
          [
            {
              action: "power.restart",
              id: request,
              reason: "the lobby is stuck",
              state: "asked",
              targets: { unit: paper },
              tokenId: agent.id,
            },
          ],
        );
        assert.deepStrictEqual(
          TestAccess.since(before, published),
          [`request.changed:${request}`],
          "the request was committed with its event, although the call failed",
        );
      }),
    ),
  );

  it.effect("refuses a token beyond its owner, and any node admin action, without asking", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const organisations = yield* Organisations;
        const { agent } = yield* scene(world);
        const beta = yield* organisations.create(world.admin, {
          name: "beta",
          budget: TestAccess.BUDGET,
        });
        const distant = yield* TestAccess.project(beta.id, "far");
        const far = yield* TestAccess.unit(distant, "away");
        const adminAgent = yield* TestAccess.agent(world.admin, [
          { scope: Access.orgScope(world.org), roleId: Access.OWNER_ROLE_ID },
        ]);
        const adminReader = yield* TestAccess.agent(world.admin, [
          { scope: Access.orgScope(beta.id), roleId: Access.VIEWER_ROLE_ID },
        ]);

        const beyondOwner = yield* Effect.flip(restart(agent, far));
        const nodeAdmin = yield* refusalOf(
          organisations.setBudget(adminAgent, world.org, { ...TestAccess.BUDGET, revision: 1 }),
        );
        const beyondOwn = yield* Effect.flip(restart(adminAgent, far));
        const unasked = yield* requestStates;
        const adminAsks = yield* refusalOf(restart(adminReader, far));
        const checks = yield* authorizer.evaluate(adminReader, [
          { action: "org.setBudget", targets: { org: beta.id } },
          { action: "power.restart", targets: { unit: far } },
        ]);
        const requests = yield* requestStates;

        assert.strictEqual(beyondOwner._tag, "NotFound", "her owner sees nothing of it");
        assert.strictEqual(
          nodeAdmin,
          "Forbidden",
          "the node admin switch never flows into a token",
        );
        assert.strictEqual(
          beyondOwn._tag,
          "NotFound",
          "her owner reaches it, her own grants do not: it is not there to ask for",
        );
        assert.deepStrictEqual(unasked, [], "and nothing was asked");
        assert.strictEqual(
          adminAsks,
          "ApprovalRequired",
          "a grant that only reads reaches it, so the matrix lets her ask",
        );
        assert.deepStrictEqual(
          Arr.map(checks.decisions, (decision) => decision.status),
          ["deny", "ask"],
        );
        assert.deepStrictEqual(requests, ["asked"], "only the matrix action filed a request");
      }),
    ),
  );

  it.effect("runs an allowed-once request exactly once, however many retries race", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const { agent, lena, paper } = yield* scene(world);
        const request = yield* askedBy(restart(agent, paper));
        const decided = yield* tokens.decide(lena, request, "allow_once");
        const conflict = yield* refusalOf(restart(agent, paper, once(request), "another payload"));

        const racing = yield* Effect.all(
          Arr.map(Arr.range(1, 3), () => Effect.exit(restart(agent, paper, once(request)))),
          { concurrency: "unbounded" },
        );
        const later = yield* refusalOf(restart(agent, paper, once(request)));
        const elsewhere = yield* refusalOf(restart(agent, paper));
        const history = yield* restarts;
        const consumed =
          yield* TestAccess.select`SELECT count(*) FROM approval_requests WHERE consumed_at IS NOT NULL`;

        assert.deepStrictEqual([decided.state, decided.allowedFor], ["allowed", "once"]);
        assert.strictEqual(conflict, "Forbidden", "it covers this payload and no other");
        assert.strictEqual(Arr.filter(racing, Exit.isSuccess).length, 1);
        assert.strictEqual(later, "Forbidden", "a spent approval covers nothing");
        assert.deepStrictEqual(history, [`token:${agent.id} under ${request}`]);
        assert.strictEqual(elsewhere, "ApprovalRequired", "once is once: another call asks again");
        assert.deepStrictEqual(consumed, [[1]]);
      }),
    ),
  );

  it.effect("spends an approval before its external change lands, then records under it", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const tokens = yield* Tokens;
        const { agent, lena, paper } = yield* scene(world);
        const landings = yield* Ref.make(0);
        const failNext = yield* Ref.make(true);
        const change = Effect.fn("GateTest.change")(function* (options?: RunOptions) {
          const proof = yield* authorizer.authorize(
            agent,
            "power.restart",
            { unit: paper },
            { note: "now" },
            options,
          );
          yield* Ref.update(landings, (n) => n + 1);
          if (yield* Ref.getAndSet(failNext, false)) {
            return yield* Effect.fail({ _tag: "LandingFailed" } as const);
          }
          return yield* authorizer.record(proof, recordRestart);
        });
        const lost = yield* askedBy(change());
        const landedBeforeAnswer = yield* Ref.get(landings);
        yield* tokens.decide(lena, lost, "allow_once");
        const failed = yield* refusalOf(change(once(lost)));
        const gone = yield* refusalOf(change(once(lost)));

        const request = yield* askedBy(change());
        yield* tokens.decide(lena, request, "allow_once");
        const ran = yield* change(once(request));
        const spent = yield* refusalOf(change(once(request)));
        const landed = yield* Ref.get(landings);
        const history = yield* restarts;

        assert.strictEqual(landedBeforeAnswer, 0, "nothing lands while the owner decides");
        assert.strictEqual(failed, "LandingFailed");
        assert.strictEqual(gone, "Forbidden", "a landing that failed spent its approval");
        assert.strictEqual(ran, request);
        assert.strictEqual(spent, "Forbidden");
        assert.strictEqual(landed, 2, "a spent approval lands nothing");
        assert.deepStrictEqual(history, [`token:${agent.id} under ${request}`]);
      }),
    ),
  );

  it.effect("refuses an approval named by another call, token or for no request at all", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const { agent, lena, lobby, paper } = yield* scene(world);
        const sibling = yield* TestAccess.agent(lena, VIEWER_ON(world.org));
        const request = yield* askedBy(restart(agent, paper));
        yield* tokens.decide(lena, request, "allow_once");

        const otherUnit = yield* refusalOf(restart(agent, lobby, once(request)));
        const otherToken = yield* refusalOf(restart(sibling, paper, once(request)));
        const unknown = yield* refusalOf(
          restart(agent, paper, once(Ids.RequestId.make(`req_${TestAccess.NOWHERE}`))),
        );
        const ran = yield* restart(agent, paper, once(request));

        assert.deepStrictEqual(
          [otherUnit, otherToken, unknown],
          ["Forbidden", "Forbidden", "Forbidden"],
        );
        assert.strictEqual(ran, request, "the refusals spent nothing");
      }),
    ),
  );

  it.effect("keeps an allowed request for a retry that comes late", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const { agent, lena, paper } = yield* scene(world);
        const request = yield* askedBy(restart(agent, paper));
        yield* TestClock.adjust("23 hours");
        yield* tokens.decide(lena, request, "allow_once");
        yield* TestClock.adjust("2 hours");
        const ran = yield* restart(agent, paper, once(request));
        const filed = yield* requestStates;

        assert.strictEqual(ran, request, "the late approval, not a fresh request");
        assert.deepStrictEqual(filed, ["allowed"]);
      }),
    ),
  );

  it.effect("ends only the allowances a deleted place touches", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const tokens = yield* Tokens;
        const commits = yield* CommitCoordinator;
        const { agent, lena, lobby, paper } = yield* scene(world);
        for (const unit of [paper, lobby]) {
          const request = yield* askedBy(restart(agent, unit));
          yield* tokens.decide(lena, request, "allow_session");
        }
        yield* commits.commit(
          Effect.map(
            authorizer.invalidateAllowances({
              scope: Access.unitScope(lobby),
              resourceId: lobby,
            }),
            (event) => ({ result: undefined, events: [event] }),
          ),
        );
        const { value: standing } = yield* tokens.allowances(lena);

        assert.deepStrictEqual(
          Arr.map(standing, (allowance) => allowance.targets),
          [{ unit: paper }],
        );
      }),
    ),
  );

  it.effect("binds an approval to the checks it was shown", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const { agent, lena, paper, lobby } = yield* scene(world);
        const shown = {
          additionalChecks: [{ action: "power.restart" as const, targets: { unit: lobby } }],
        };
        const request = yield* askedBy(restart(agent, paper, shown));
        yield* tokens.decide(lena, request, "allow_once");
        const widened = {
          approval: request,
          additionalChecks: [
            ...shown.additionalChecks,
            { action: "power.stop" as const, targets: { unit: lobby } },
          ],
        };
        const refused = yield* refusalOf(restart(agent, paper, widened));
        const history = yield* restarts;

        assert.strictEqual(refused, "Forbidden");
        assert.deepStrictEqual(history, []);
      }),
    ),
  );

  it.effect("honours an allowance for one hour, for the same token, action and targets", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const { agent, lena, lobby, paper } = yield* scene(world);
        const sibling = yield* TestAccess.agent(lena, VIEWER_ON(world.org));
        const request = yield* askedBy(restart(agent, paper));
        yield* tokens.decide(lena, request, "allow_session");

        const retried = yield* restart(agent, paper, once(request));
        const otherPayload = yield* restart(agent, paper, {}, "any payload");
        const plain = yield* restart(agent, paper);
        const otherUnit = yield* refusalOf(restart(agent, lobby));
        const otherToken = yield* refusalOf(restart(sibling, paper));
        const pinned = yield* refusalOf(
          restart(agent, paper, { constraints: { graceSeconds: 30 } }),
        );
        const { value: standing } = yield* tokens.allowances(lena);

        yield* TestClock.adjust("59 minutes");
        const stillStanding = yield* restart(agent, paper);
        yield* TestClock.adjust("1 minute");
        const expired = yield* refusalOf(restart(agent, paper));
        const { value: afterAnHour } = yield* tokens.allowances(lena);
        const history = yield* restarts;

        assert.deepStrictEqual(
          [retried, otherPayload, plain, stillStanding],
          Arr.map(Arr.range(1, 4), () => request),
        );
        assert.deepStrictEqual(
          [otherUnit, otherToken, pinned],
          ["ApprovalRequired", "ApprovalRequired", "ApprovalRequired"],
        );
        assert.deepStrictEqual(
          Arr.map(standing, ({ action, requestId, targets, tokenId }) => ({
            action,
            requestId,
            targets,
            tokenId,
          })),
          [
            {
              action: "power.restart",
              requestId: request,
              targets: { unit: paper },
              tokenId: agent.id,
            },
          ],
        );
        assert.strictEqual(expired, "ApprovalRequired", "an hour later the token asks again");
        assert.deepStrictEqual(afterAnHour, []);
        assert.deepStrictEqual(
          history,
          Arr.map(Arr.range(1, 4), () => `token:${agent.id} under ${request}`),
        );
      }),
    ),
  );

  it.effect("binds an allowance to the argument constraints it was asked with", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const { agent, lena, paper } = yield* scene(world);
        const graceful = { constraints: { graceSeconds: 30 } };
        const request = yield* askedBy(restart(agent, paper, graceful));
        yield* tokens.decide(lena, request, "allow_session");
        const same = yield* restart(agent, paper, graceful, "a second payload");
        const other = yield* refusalOf(restart(agent, paper, { constraints: { graceSeconds: 0 } }));
        const none = yield* refusalOf(restart(agent, paper));

        assert.strictEqual(same, request);
        assert.deepStrictEqual([other, none], ["ApprovalRequired", "ApprovalRequired"]);
      }),
    ),
  );

  it.effect("ends an allowance the moment a role, membership, token or share changes", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const roles = yield* Roles;
        const memberships = yield* Memberships;
        const shares = yield* Shares;
        const organisations = yield* Organisations;
        const { agent, lena, lenaMembership, paper } = yield* scene(world);
        const beta = yield* organisations.create(world.admin, {
          name: "beta",
          budget: TestAccess.BUDGET,
        });
        const custom = yield* roles.create(world.admin, world.org, {
          name: "Moderator",
          levels: MODERATOR,
        });

        /** Lena allows the agent's restarts for the session; the next change must end that. */
        const allowed = Effect.gen(function* () {
          const request = yield* askedBy(restart(agent, paper));
          yield* tokens.decide(lena, request, "allow_session");
          yield* restart(agent, paper);
        });
        const standing = Effect.map(tokens.allowances(lena), ({ value }) => value.length);
        const ended = Effect.gen(function* () {
          const left = yield* standing;
          const next = yield* refusalOf(restart(agent, paper));
          return [left, next];
        });

        yield* allowed;
        yield* roles.update(world.admin, world.org, custom.id, {
          name: "Moderator",
          levels: custom.levels,
          revision: custom.revision,
        });
        const afterRole = yield* ended;

        yield* allowed;
        yield* memberships.update(world.admin, lenaMembership.id, {
          role: Access.OWNER_ROLE_ID,
        });
        const afterMembership = yield* ended;

        yield* allowed;
        yield* shares.create(world.admin, {
          scope: Access.unitScope(paper),
          receivingOrgId: beta.id,
        });
        const afterShare = yield* ended;

        yield* allowed;
        yield* tokens.revoke(lena, agent.id);
        const afterToken = yield* standing;
        const revoked = yield* refusalOf(restart(agent, paper));

        assert.deepStrictEqual(afterRole, [0, "ApprovalRequired"]);
        assert.deepStrictEqual(afterMembership, [0, "ApprovalRequired"]);
        assert.deepStrictEqual(afterShare, [0, "ApprovalRequired"]);
        assert.strictEqual(afterToken, 0);
        assert.strictEqual(revoked, "Unauthenticated");
      }),
    ),
  );

  it.effect("turns a rejection into a clean refusal on every retry naming it", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const { agent, lena, paper } = yield* scene(world);
        const request = yield* askedBy(restart(agent, paper));
        const decided = yield* tokens.decide(lena, request, "reject");
        const twice = yield* refusalOf(tokens.decide(lena, request, "allow_once"));

        const first = yield* Effect.flip(restart(agent, paper, once(request)));
        const second = yield* Effect.flip(restart(agent, paper, once(request)));
        const conflict = yield* refusalOf(restart(agent, paper, once(request), "another payload"));
        const requests = yield* requestStates;
        const history = yield* restarts;

        assert.strictEqual(decided.state, "rejected");
        assert.strictEqual(twice, "Conflict");
        assert.deepStrictEqual(
          Arr.map([first, second], (error) => [
            error._tag,
            "requestId" in error ? error.requestId : null,
          ]),
          [
            ["ApprovalRejected", request],
            ["ApprovalRejected", request],
          ],
        );
        assert.strictEqual(conflict, "Forbidden");
        assert.deepStrictEqual(requests, ["rejected"]);
        assert.deepStrictEqual(history, []);
      }),
    ),
  );

  it.effect("asks again once a request went unanswered for a day", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const { agent, lena, paper } = yield* scene(world);
        const request = yield* askedBy(restart(agent, paper));
        yield* TestClock.adjust("23 hours");
        const waiting = yield* askedBy(restart(agent, paper, once(request)));
        yield* TestClock.adjust("1 hour");
        const { value: listed } = yield* tokens.requests(lena);
        const tooLate = yield* refusalOf(tokens.decide(lena, request, "allow_once"));
        const named = yield* refusalOf(restart(agent, paper, once(request)));
        const renewed = yield* askedBy(restart(agent, paper));
        const requests = yield* requestStates;

        assert.strictEqual(waiting, request);
        assert.deepStrictEqual(
          Arr.map(listed, ({ state }) => state),
          ["expired"],
        );
        assert.strictEqual(tooLate, "Conflict");
        assert.strictEqual(named, "Forbidden", "an expired request covers nothing");
        assert.notStrictEqual(renewed, request);
        assert.deepStrictEqual(Arr.sort(Arr.map(requests, String), Order.String), [
          "asked",
          "expired",
        ]);
      }),
    ),
  );

  it.effect("rechecks the owner's rights when an allowed request finally runs", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const memberships = yield* Memberships;
        const { agent, lena, lenaMembership, paper } = yield* scene(world);
        const request = yield* askedBy(restart(agent, paper));
        yield* tokens.decide(lena, request, "allow_once");
        yield* memberships.update(world.admin, lenaMembership.id, {
          role: Access.VIEWER_ROLE_ID,
        });
        const refused = yield* refusalOf(restart(agent, paper, once(request)));
        const history = yield* restarts;

        assert.strictEqual(refused, "Forbidden", "the owner no longer holds Power write");
        assert.deepStrictEqual(history, []);
      }),
    ),
  );

  it.effect("never lets a token answer a request", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const tokens = yield* Tokens;
        const { agent, lena, paper } = yield* scene(world);
        const powerful = yield* TestAccess.agent(lena, [
          { scope: Access.orgScope(world.org), roleId: Access.OWNER_ROLE_ID },
        ]);
        const request = yield* askedBy(restart(agent, paper));

        const own = yield* refusalOf(tokens.decide(agent, request, "allow_once"));
        const sibling = yield* refusalOf(tokens.decide(powerful, request, "allow_session"));
        const direct = yield* Effect.flip(
          authorizer.run(powerful, "request.decide", { resource: request }, {}, () =>
            Effect.succeed({ result: undefined }),
          ),
        );
        const checked = yield* authorizer.evaluate(powerful, [
          { action: "request.decide", targets: { resource: request } },
        ]);
        const stranger = yield* refusalOf(tokens.decide(world.admin, request, "allow_once"));
        const requests = yield* requestStates;

        assert.deepStrictEqual(
          [own, sibling],
          ["TokenCannotDecideRequest", "TokenCannotDecideRequest"],
        );
        assert.strictEqual(direct._tag, "Forbidden", "the rule table refuses it too");
        assert.deepStrictEqual(checked.decisions, [
          {
            status: "deny",
            reason: "Sign in as a person to do this.",
            missing: [{ kind: "person" }],
          },
        ]);
        assert.strictEqual(stranger, "NotFound", "nobody answers for another owner");
        assert.deepStrictEqual(requests, ["asked"]);
      }),
    ),
  );

  it.effect.each(["token", "target", "place"] as const)(
    "refuses an approved call after losing its %s",
    (loss) =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const tokens = yield* Tokens;
          const { agent, lena, paper } = yield* scene(world);
          const request = yield* askedBy(restart(agent, paper));
          yield* tokens.decide(lena, request, "allow_once");
          if (loss === "token") {
            yield* tokens.revoke(lena, agent.id);
          } else {
            const commits = yield* CommitCoordinator;
            const organisations = yield* Organisations;
            const other = yield* organisations.create(world.admin, {
              name: "elsewhere",
              budget: TestAccess.BUDGET,
            });
            const destination = yield* TestAccess.project(other.id, "destination");
            yield* commits.commit(
              SqlClient.SqlClient.use((sql) =>
                Effect.as(
                  loss === "target"
                    ? sql`UPDATE units SET deleted_at = 1 WHERE id = ${paper}`
                    : sql`UPDATE units SET project_id = ${destination} WHERE id = ${paper}`,
                  { result: undefined },
                ),
              ),
            );
          }
          const refused = yield* refusalOf(restart(agent, paper, once(request)));
          assert.strictEqual(refused, loss === "token" ? "Unauthenticated" : "NotFound");
          const history = yield* restarts;
          assert.deepStrictEqual(history, []);
          const consumed =
            yield* TestAccess.select`SELECT consumed_at FROM approval_requests WHERE id = ${request}`;
          assert.deepStrictEqual(consumed, [[null]]);
        }),
      ),
  );

  it.effect("reads the caller's standing fresh in the transaction, never from the principal", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authenticator = yield* Authenticator;
        const memberships = yield* Memberships;
        const { lena, lenaMembership, paper } = yield* scene(world);
        const elsewhere = yield* authenticator.login("lena", TestAccess.PASSWORD);

        const asOwner = yield* restart(lena, paper);
        yield* memberships.remove(world.admin, lenaMembership.id);
        const withoutRole = yield* refusalOf(restart(lena, paper));
        yield* authenticator.logout(lena.id);
        const signedOut = yield* refusalOf(restart(lena, paper));
        const otherSession = yield* refusalOf(restart(elsewhere.principal, paper));
        yield* TestClock.adjust("30 days");
        const expired = yield* refusalOf(restart(elsewhere.principal, paper));

        assert.isNull(asOwner);
        assert.strictEqual(withoutRole, "NotFound", "she sees nothing of it anymore");
        assert.strictEqual(signedOut, "Unauthenticated");
        assert.strictEqual(otherSession, "NotFound", "her other session is still signed in");
        assert.strictEqual(expired, "Unauthenticated");
      }),
    ),
  );

  it.effect("evaluates checks from one snapshot with the rules run uses, and changes nothing", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const { agent, games, lena, paper } = yield* scene(world);
        const volume = yield* TestAccess.volume(games, "world", [paper]);
        const checks = [
          { action: "power.restart", targets: { unit: paper } },
          { action: "power.read", targets: { unit: paper } },
          { action: "volume.restore", targets: { volume } },
          { action: "org.setBudget", targets: { org: world.org } },
          {
            action: "unit.delete",
            targets: { unit: Ids.UnitId.make(`unt_${TestAccess.NOWHERE}`) },
          },
        ] as const;
        const before = yield* world.published;
        const asAgent = yield* authorizer.evaluate(agent, checks);
        const asOwner = yield* authorizer.evaluate(lena, checks);
        const asAdmin = yield* authorizer.evaluate(world.admin, checks);
        const after = yield* world.published;
        const requests = yield* requestStates;
        const statuses = (result: Access.CheckResult) =>
          Arr.map(result.decisions, (decision) => decision.status);

        assert.deepStrictEqual(statuses(asAgent), ["ask", "allow", "ask", "deny", "deny"]);
        assert.deepStrictEqual(statuses(asOwner), ["allow", "allow", "allow", "deny", "deny"]);
        assert.deepStrictEqual(statuses(asAdmin), ["allow", "allow", "allow", "allow", "deny"]);
        assert.deepStrictEqual(asAgent.decisions[2]?.missing, [
          { kind: "level", category: "data", level: "full", scope: Access.projectScope(games) },
          { kind: "level", category: "power", level: "write", scope: Access.unitScope(paper) },
        ]);
        assert.strictEqual(asAgent.decisions[4]?.reason, "The target does not exist.");
        assert.match(asAgent.cursor, new RegExp(`:${before.length}$`, "u"));
        assert.deepStrictEqual(after, before);
        assert.deepStrictEqual(requests, []);
      }),
    ),
  );

  it.effect("runs alloco's own actions as the system, with the reason in the proof", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const { paper } = yield* scene(world);
        const actor = yield* authorizer.runSystem(
          "crash halt",
          "power.stop",
          { unit: paper },
          (proof) => Effect.succeed({ result: [proof.actor, proof.action, proof.targets] }),
        );
        assert.deepStrictEqual(actor, [
          { kind: "system", reason: "crash halt" },
          "power.stop",
          { unit: paper },
        ]);
      }),
    ),
  );

  it.effect("refuses conflicting target fields and approving requests for revoked tokens", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const tokens = yield* Tokens;
        const { agent, games, lena, lobby, paper } = yield* scene(world);

        const checked = yield* authorizer.evaluate(world.admin, [
          { action: "power.restart", targets: { scope: Access.unitScope(paper), unit: lobby } },
          { action: "power.restart", targets: { unit: paper, project: games } },
          { action: "power.restart", targets: { scope: Access.unitScope(paper), unit: paper } },
        ]);
        const request = yield* askedBy(restart(agent, paper));
        yield* tokens.revoke(lena, agent.id);
        const approveRevoked = yield* refusalOf(tokens.decide(lena, request, "allow_session"));
        const { value: allowances } = yield* tokens.allowances(lena);

        assert.deepStrictEqual(
          Arr.map(checked.decisions, (decision) => [decision.status, decision.reason]),
          [
            ["deny", "The target does not exist."],
            ["deny", "The target does not exist."],
            ["allow", null],
          ],
        );
        assert.strictEqual(approveRevoked, "Conflict");
        assert.deepStrictEqual(allowances, []);
      }),
    ),
  );
});
