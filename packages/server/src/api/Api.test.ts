import { Access, Catalog } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { Authenticator } from "#access/Authenticator.ts";
import { ADMIN, NOWHERE, select } from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";
import { EngineAvailability } from "#units/EngineAvailability.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import {
  answers,
  answersProblem,
  as,
  bodyAs,
  encodeJson,
  harness,
  HOST,
  inviteBob,
  isCursor,
  makeVolume,
  PASSWORD,
  PORT,
  Problem,
  PROJECT,
  type Request,
  seed,
  sessionOf,
  signIn,
  withAdmin,
  withApi,
  withSeed,
  mint,
} from "./TestHttp.ts";

layer(TestStore.platform, { buildPerTest: true })("api", (it) => {
  describe("security", () => {
    it.effect(
      "guards every answer, refuses unknown hosts with 421",
      withApi(function* ({ send }) {
        const health = yield* send("/api/live");
        assert.strictEqual(health.status, 200);
        assert.deepStrictEqual(health.json, { status: "ok", version: "0.0.0", buildId: "0.0.0" });
        assert.strictEqual(health.headers["x-frame-options"], "DENY");
        assert.strictEqual(health.headers["x-content-type-options"], "nosniff");
        assert.strictEqual(health.headers["referrer-policy"], "no-referrer");
        assert.strictEqual(health.headers["cache-control"], "no-store");
        assert.include(health.headers["content-security-policy"], "frame-ancestors 'none'");
        assert.include(health.headers["content-security-policy"], `ws://${HOST}`);

        const rebound = yield* send("/api/live", { host: `evil.test:${PORT}` });
        assert.strictEqual(rebound.status, 421);
        assert.strictEqual(rebound.headers["content-type"], "application/problem+json");
        assert.strictEqual(rebound.headers["x-frame-options"], "DENY");
        yield* as(Problem)(rebound.json);

        const missing = yield* send("/api/nowhere");
        assert.strictEqual(missing.status, 404);
        assert.strictEqual(missing.headers["content-type"], "application/problem+json");
        assert.strictEqual(missing.headers["x-content-type-options"], "nosniff");
        yield* as(Problem)(missing.json);

        const spec = yield* send("/openapi.json");
        assert.strictEqual(spec.status, 200);
        assert.isUndefined(spec.headers["cache-control"]);
      }),
    );

    it.effect(
      "refuses cookie mutations from other origins, not bearer ones",
      withAdmin(function* ({ send, cookie }, { org }) {
        const create = (request: Request) =>
          send(`/api/orgs/${org}/projects`, { method: "POST", json: PROJECT, ...request });
        yield* answersProblem(create({ cookie, origin: false }), 403);
        yield* answersProblem(create({ cookie, origin: "https://evil.test" }), 403);
        yield* answersProblem(
          send(`/api/orgs/${org}`, { cookie, origin: "https://evil.test" }),
          403,
        );
        yield* answersProblem(
          send(`/api/orgs/${org}/projects`, { method: "POST", cookie, text: "not json" }),
          415,
        );
        yield* answers(create({ cookie }), 201);

        const minted = yield* mint(send, cookie, [
          { scope: Access.orgScope(org), roleId: Access.OWNER_ROLE_ID },
        ]);
        const bearer = yield* create({ bearer: minted.secret, json: { name: "from-ci" } });
        assert.strictEqual(bearer.status, 201);
        // A forged bearer never falls back to the cookie riding along.
        const forged = yield* create({ bearer: "tok_nope", cookie, json: { name: "forged" } });
        assert.strictEqual(forged.status, 401);
      }),
    );

    it.effect(
      "lists a token the organisations it holds a role in, not all its owner's",
      withAdmin(function* ({ send, cookie }, { org }) {
        const other = yield* send
          .post("/api/orgs", cookie, { name: "friends", budget: ADMIN.budget })
          .pipe(bodyAs(Access.Organisation));
        const listed = (request: Request) =>
          send("/api/orgs", request).pipe(
            bodyAs(Access.OrganisationList),
            Effect.map(({ organisations }) => Arr.map(organisations, ({ id }) => id)),
          );
        const minted = yield* mint(send, cookie, [
          { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
        ]);
        const owners = yield* listed({ cookie });
        const narrow = yield* listed({ bearer: minted.secret });
        assert.sameMembers(owners, [org, other.id]);
        assert.deepStrictEqual(narrow, [org]);
        yield* answersProblem(send(`/api/orgs/${other.id}`, { bearer: minted.secret }), 404);
      }),
    );
  });

  describe("auth", () => {
    it.effect("bootstraps, signs in with an HttpOnly cookie, reads /api/me and signs out", () =>
      TestLifecycle.bare(
        Effect.gen(function* () {
          const { send, logged } = yield* harness;
          const authenticator = yield* Authenticator;
          const minted = yield* authenticator.createBootstrapToken;
          const code = Redacted.value(minted);
          const bootstrap = {
            token: code,
            username: ADMIN.username,
            password: PASSWORD,
            organisationName: ADMIN.organisationName,
            budget: ADMIN.budget,
          };
          const made = yield* send("/api/auth/bootstrap", { method: "POST", json: bootstrap });
          assert.strictEqual(made.status, 201);
          yield* as(Access.Bootstrapped)(made.json);
          const again = yield* send("/api/auth/bootstrap", { method: "POST", json: bootstrap });
          assert.strictEqual(again.status, 409);

          const login = yield* send("/api/auth/login", {
            method: "POST",
            json: { username: ADMIN.username, password: PASSWORD },
          });
          assert.strictEqual(login.status, 200);
          const session = sessionOf(login);
          assert.isTrue(session.options?.httpOnly);
          assert.strictEqual(session.options?.sameSite, "lax");
          assert.isFalse(session.options?.secure);
          assert.strictEqual(session.options?.path, "/");

          const me = yield* send.get("/api/me", session.value);
          assert.strictEqual(me.status, 200);
          const read = yield* as(Access.Me)(me.json);
          assert.strictEqual(read.person.username, ADMIN.username);
          assert.isTrue(isCursor(read.cursor));
          assert.deepStrictEqual(read.node, Access.Permission.literals);

          const out = yield* send.post("/api/auth/logout", session.value);
          assert.strictEqual(out.status, 204);
          assert.strictEqual(sessionOf(out).value, "");

          // Revoking another session ends it.
          const primary = yield* signIn(send);
          const extra = yield* send("/api/auth/login", {
            method: "POST",
            json: { username: ADMIN.username, password: PASSWORD },
          }).pipe(bodyAs(Access.SignedIn));
          yield* answers(send.delete(`/api/me/sessions/${extra.sessionId}`, primary), 204);

          const gone = yield* send.get("/api/me", session.value);
          assert.strictEqual(gone.status, 401);
          assert.strictEqual(gone.headers["content-type"], "application/problem+json");
          const problem = yield* as(Problem)(gone.json);
          assert.strictEqual(problem.type, "https://alloco.dev/problems/unauthenticated");

          const entries = yield* logged;
          const lines = Arr.join(entries, "\n");
          assert.include(lines, '"event":"http.request"');
          assert.notInclude(lines, session.value);
          assert.notInclude(lines, code);
          assert.notInclude(lines, PASSWORD);
        }),
      ),
    );

    it.effect(
      "answers malformed and unusable payloads as RFC 9457 problems",
      withAdmin(function* ({ send, cookie }, { org }) {
        const malformed = yield* send.post(`/api/orgs/${org}/projects`, cookie);
        assert.strictEqual(malformed.status, 400);
        assert.strictEqual(malformed.headers["content-type"], "application/problem+json");
        const { project, first } = yield* seed(send, cookie, org);
        const retuned = yield* send.patch(`/api/units/${first.id}`, cookie, {
          limits: { cpuMillis: 2000, memoryMiB: 2048, pidsLimit: 256 },
        });
        assert.strictEqual(
          retuned.status,
          400,
          "a change to what a server holds names its revision",
        );
        const unreachable = yield* send.post(`/api/projects/${project.id}/units`, cookie, {
          name: "late",
          kind: "app",
          startsAfter: [`unt_${NOWHERE}`],
        });
        assert.strictEqual(unreachable.status, 422);
        assert.strictEqual(unreachable.headers["content-type"], "application/problem+json");
        const problem = yield* as(Problem)(unreachable.json);
        assert.strictEqual(problem.type, "https://alloco.dev/problems/validation");
        const hidden = yield* send.get(`/api/units/unt_${NOWHERE}`, cookie);
        assert.strictEqual(hidden.status, 404);
      }),
    );
  });

  describe("resources", () => {
    it.effect(
      "makes up a secret, never returns it, and replaces one only by its revision",
      withAdmin(function* ({ send, cookie }, { org }) {
        const project = yield* send
          .post(`/api/orgs/${org}/projects`, cookie, PROJECT)
          .pipe(bodyAs(Catalog.Project));
        const url = `/api/projects/${project.id}/variables`;
        const generate = (extra: object) =>
          send.post(url, cookie, { edits: [{ op: "generate", key: "RCON", ...extra }] });
        const reveal = Effect.fnUntraced(function* () {
          const { json } = yield* send.post(`${url}/RCON/reveal`, cookie);
          return (yield* as(Catalog.RevealedSecret)(json)).value;
        });

        const made = yield* generate({ revision: null });
        assert.strictEqual(made.status, 200);
        const [variable] = yield* as(Schema.Array(Catalog.Variable))(made.json);
        assert.isDefined(variable);
        assert.deepInclude(variable, { key: "RCON", kind: "secret", value: null });
        const first = yield* reveal();
        assert.match(first, /^[A-Za-z0-9]{32}$/u);
        const answered = yield* encodeJson(made.json).pipe(Effect.orDie);
        assert.notInclude(answered, first);

        const again = yield* generate({ revision: null });
        assert.strictEqual(again.status, 409);
        assert.nestedPropertyVal(
          again.json,
          "detail",
          `RCON already exists at revision ${variable.revision}. To replace it, send that revision.`,
        );
        const kept = yield* reveal();
        assert.strictEqual(kept, first);

        yield* answers(generate({ revision: variable.revision, length: 64 }), 200);
        const second = yield* reveal();
        assert.match(second, /^[A-Za-z0-9]{64}$/u);
        assert.notStrictEqual(second.slice(0, 32), first);
        for (const length of [15, 257, 20.5]) {
          yield* answers(generate({ revision: variable.revision + 1, length }), 400);
        }
      }),
    );
  });

  describe("runtime", () => {
    it.effect(
      "answers a retryable 503 for a start while the engine recovers, and still stops",
      withSeed(function* ({ send, cookie, first }) {
        yield* TestLifecycle.desire(first.id);
        const act = (verb: string) => send.post(`/api/units/${first.id}/actions/${verb}`, cookie);
        yield* answers(act("start"), 200);
        const phase = yield* EngineAvailability;
        yield* phase.tell("full");
        const refused = yield* act("start");
        const recovering = yield* answersProblem(Effect.succeed(refused), 503);
        assert.strictEqual(recovering.type, "https://alloco.dev/problems/unavailable");
        assert.deepInclude(refused.json, {
          service: "engine",
          detail:
            "The engine is back, and alloco is still recording its volumes again. Try again in a moment.",
        });
        yield* answers(act("stop"), 200);
        yield* phase.tell("recovered");
        yield* answers(act("start"), 200);
      }),
    );

    it.effect(
      "refuses a retry, a start anyway, a create and an edit while the engine recovers",
      withSeed(
        function* ({ send, cookie, project, first }, { admin }) {
          const volume = yield* makeVolume(send, cookie, project.id, "world");
          yield* TestLifecycle.prepare(admin, volume.id);
          const [[operationId] = []] = yield* select`SELECT id FROM operation LIMIT 1`;
          yield* (yield* EngineAvailability).tell("full");
          const calls = [
            send.post(`/api/operations/${String(operationId)}/recover`, cookie, {
              decision: "retry",
            }),
            send.post(`/api/units/${first.id}/actions/cancel-wait`, cookie),
            send.post(`/api/projects/${project.id}/units`, cookie, {
              name: "recovering",
              kind: "app",
              process: { image: "registry.example/paper@sha256:abc", user: { uid: 1, gid: 1 } },
            }),
            send.patch(`/api/units/${first.id}`, cookie, {
              revision: first.revision,
              limits: { cpuMillis: 500, memoryMiB: 256, pidsLimit: 128 },
            }),
          ];
          for (const call of calls) {
            const refused = yield* answersProblem(call, 503);
            assert.strictEqual(refused.type, "https://alloco.dev/problems/unavailable");
          }
          const abandon = send.post(`/api/operations/${String(operationId)}/recover`, cookie, {
            decision: "abandon",
          });
          const settled = yield* answersProblem(abandon, 409);
          assert.strictEqual(settled.type, "https://alloco.dev/problems/conflict");
        },
        { helpers: () => Effect.succeed({ exitCode: 0, logs: "" }) },
      ),
    );

    it.effect(
      "answers 503 before an engine operation takes a lock while the engine is down",
      withSeed(
        function* ({ send, cookie, project, first }, { admin }) {
          const volume = yield* makeVolume(send, cookie, project.id, "world");
          yield* TestLifecycle.prepare(admin, volume.id);
          yield* TestLifecycle.mount(first.id, volume.id, "/data");
          const backup = yield* TestLifecycle.backedUp(volume.id);
          const calls = (who: string) => [
            send.post(`/api/volumes/${volume.id}/backups`, who),
            send.post(`/api/backups/${backup}/restore`, who, {}),
            send.post(`/api/units/${first.id}/actions/update`, who),
            send.delete(`/api/units/${first.id}`, who),
            send.post(`/api/projects/${project.id}/builds`, who, {
              repository: "https://github.com/acme/app",
              ref: "main",
            }),
            send.post(`/api/units/${first.id}/files/rename`, who, {
              from: "/data/a",
              to: "/data/b",
            }),
            send.post(`/api/units/${first.id}/files/delete`, who, { path: "/data/a" }),
          ];
          const journaled = select`
              SELECT (SELECT count(*) FROM operation), (SELECT count(*) FROM operation_lock)
            `;
          const before = yield* journaled;

          const otherOrg = yield* send
            .post("/api/orgs", cookie, { name: "outsider", budget: ADMIN.budget })
            .pipe(bodyAs(Access.Organisation));
          yield* inviteBob(send, cookie, Access.orgScope(otherOrg.id), Access.OWNER_ROLE_ID);
          const bob = yield* signIn(send, "bob");

          yield* TestLifecycle.engineDown;
          for (const call of calls(cookie)) {
            const offline = yield* answersProblem(call, 503);
            assert.strictEqual(offline.type, "https://alloco.dev/problems/engine-offline");
          }
          // A caller who cannot see the target still gets 404, never 503 leaking node state.
          for (const call of calls(bob)) yield* answersProblem(call, 404);
          const after = yield* journaled;
          assert.deepStrictEqual(after, before, "nothing was journaled or locked");

          yield* TestLifecycle.engineUp;
          const [backUp = Effect.die("no call")] = calls(cookie);
          yield* answers(backUp, 202);
        },
        { helpers: () => Effect.succeed({ exitCode: 0, logs: "" }) },
      ),
    );
  });
});
