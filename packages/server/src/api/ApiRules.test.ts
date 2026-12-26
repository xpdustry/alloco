/**
 * Boundary rules of the API a mutation run found loose: the content security policy every answer
 * carries, a request judged by its Authorization alone on routes and streams, the order refusals
 * come in (who may not see, then who may not act, then the engine), and what a problem says.
 */
import { Access, type Api, Errors } from "@alloco/contract";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpRouter, HttpServerResponse } from "effect/http";
import type { HttpApiEndpoint } from "effect/http-api";
import * as Layer from "effect/Layer";
import { Reactivity } from "effect/reactivity";
import * as Schema from "effect/Schema";

import { Authenticator } from "#access/Authenticator.ts";
import { FilesOverDiskLimit } from "#storage/StorageErrors.ts";
import { fromSqlError, isDiskFailure, StoreError } from "#store/StoreErrors.ts";
import * as TestStore from "#store/TestStore.ts";
import { DISK_FAILED } from "#system/SelfUpdate.ts";
import { LoginThrottled, SystemBackupFailed } from "#system/SystemErrors.ts";
import * as TestSystem from "#system/TestSystem.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import { MEDIA_POLICY, normalizeProblem } from "./HttpSecurity.ts";
import { type ProblemOf, problems } from "./ProblemMap.ts";
import {
  answersProblem,
  elsewhere,
  harnessOf,
  inviteBob,
  routes,
  signIn,
  testWith,
  withAdmin,
  withApi,
  withSeed,
} from "./TestHttp.ts";

const decoder = new TextDecoder();

/** Two routes setting their own policy: one the panel's would loosen, one the media sandbox. */
const probes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/v1/probe/loose",
    HttpServerResponse.text("probe", {
      headers: { "content-security-policy": "default-src *; script-src * 'unsafe-inline'" },
    }),
  ),
  HttpRouter.add(
    "GET",
    "/v1/probe/media",
    HttpServerResponse.text("probe", { headers: { "content-security-policy": MEDIA_POLICY } }),
  ),
);
const withProbes = testWith(() => harnessOf(Layer.mergeAll(routes, probes), TestSystem.layer()));
const isConflict = Schema.is(Errors.Conflict);
const decodeBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/** The policy's directives, each to its sources. */
const directivesOf = (policy: string | undefined) =>
  Object.fromEntries(
    (policy ?? "").split(";").map((directive) => {
      const [name = "", ...sources] = directive.trim().split(/\s+/u);
      return [name, sources.join(" ")];
    }),
  );

layer(TestStore.platform, { buildPerTest: true })("api rules", (it) => {
  it.effect(
    "lets a page run only its own script and style, framed by no one",
    withApi(function* ({ send }) {
      const health = yield* send("/v1/live");
      const { "connect-src": connect, ...fixed } = directivesOf(
        health.headers["content-security-policy"],
      );
      assert.deepStrictEqual(fixed, {
        "default-src": "'none'",
        "script-src": "'self'",
        "style-src": "'self'",
        "style-src-attr": "'unsafe-inline'",
        "img-src": "'self' data:",
        "media-src": "'self'",
        "font-src": "'self'",
        "manifest-src": "'self'",
        "base-uri": "'none'",
        "form-action": "'self'",
        "frame-ancestors": "'none'",
      });
      assert.match(connect ?? "", /^'self'( ws:\/\/\S+)*$/u);
    }),
  );

  it.effect(
    "keeps the panel policy over any a route sets, but for the media sandbox",
    withProbes(function* ({ send }) {
      const loose = yield* send("/v1/probe/loose");
      const panel = directivesOf(loose.headers["content-security-policy"]);
      assert.strictEqual(panel["script-src"], "'self'");
      assert.strictEqual(panel["default-src"], "'none'");
      assert.notProperty(panel, "sandbox");
      const media = yield* send("/v1/probe/media");
      assert.strictEqual(media.headers["content-security-policy"], MEDIA_POLICY);
      assert.match(MEDIA_POLICY, /^sandbox;/u);
      assert.strictEqual(media.headers["x-frame-options"], "DENY");
    }),
  );

  it.effect(
    "judges a request sending any Authorization by it alone, on routes and streams",
    withAdmin(function* ({ send, cookie }, { org }) {
      const basic = { cookie, headers: { authorization: "Basic YWRhOmFkYQ==" } };
      const answered = yield* Effect.forEach(
        ["/v1/me", `/v1/events?scope=org:${org}`],
        (path) => Effect.map(send(path, basic), (sent) => sent.status),
        { concurrency: 1 },
      );
      assert.deepStrictEqual(answered, [401, 401]);
    }),
  );

  it.effect(
    "tells a stranger a project does not exist before reading what it was sent",
    withSeed(function* ({ send, cookie, project }) {
      const away = yield* elsewhere(send, cookie);
      yield* inviteBob(send, cookie, Access.orgScope(away.org.id), Access.OWNER_ROLE_ID);
      const bob = yield* signIn(send, "bob");
      // A start with nothing to start: what the project's own members are told is invalid.
      yield* answersProblem(
        send.post(`/v1/projects/${project.id}/units`, bob, {
          name: "probe",
          kind: "game",
          start: true,
        }),
        404,
      );
    }),
  );
});

/** A store below which the disk fails, as SQLite says it, for whoever signs in with a token. */
const brokenDisk = Layer.effect(
  Authenticator,
  Effect.map(Authenticator, (authenticator) =>
    Authenticator.of({
      ...authenticator,
      authenticateBearer: () =>
        StoreError.make({
          operation: "read",
          cause: Object.assign(new Error("disk I/O error"), { errno: 266 }),
        }),
    }),
  ),
);

describe("api problems", () => {
  it.effect("answers a failed system backup with its reason, not a bare outage", () =>
    Effect.gen(function* () {
      const detail =
        "Not enough disk space for this system backup: it needs 40 MiB, and none is usable (3.9 GiB free, 4 GiB reserved for the host). Free up space on the node and try again.";
      const answered = yield* SystemBackupFailed.make({ detail }).pipe(
        Effect.fail,
        problems,
        Effect.flip,
      );
      assert.deepInclude(answered, { _tag: "Unavailable", service: "backup_store", detail });
    }),
  );

  it.effect("reports an inode cap as inodes, not bytes", () =>
    Effect.gen(function* () {
      const full = FilesOverDiskLimit.make({
        volumeId: "vol_0000000000aaaaaaaaaaaaaaaa",
        resource: "inodes",
        bytesUsed: 10,
        incomingBytes: 1,
        capBytes: 100,
        inodesUsed: 5,
        incomingInodes: 1,
        inodesCap: 5,
      });
      const error = yield* Effect.flip(full.pipe(Effect.fail, problems));
      assert.isTrue(isConflict(error));
      assert.deepInclude(isConflict(error) ? error.capacity?.[0] : {}, {
        resource: "inodes",
        requested: 6,
        limit: 5,
      });
    }),
  );

  it.effect("rejects an undeclared outage in the endpoint handler", () =>
    Effect.gen(function* () {
      type Declared = HttpApiEndpoint.Errors<typeof Api.groups.backups.endpoints.getBackup>;
      const throttled = problems(Effect.fail(LoginThrottled.make({ retryAfterSeconds: 30 })));
      const outage: ProblemOf<LoginThrottled> = yield* Effect.flip(throttled);
      // @ts-expect-error -- getBackup does not declare TooManyRequests.
      const undeclared: Declared["_tag"] = outage._tag;
      assert.deepStrictEqual([undeclared, outage.retryAfterSeconds], ["TooManyRequests", 30]);
    }),
  );

  it.effect("keeps internal store failures out of problem responses", () =>
    Effect.gen(function* () {
      const fault = StoreError.make({ operation: "read", cause: "private" });
      const exit = yield* Effect.exit(problems(Effect.fail(fault)));
      assert.isTrue(Exit.isFailure(exit) && exit.cause.reasons.every((r) => r._tag === "Die"));
    }),
  );

  it.effect("says that the disk failed, and logs why, when the login check cannot read it", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const domain = brokenDisk.pipe(Layer.provideMerge(TestSystem.layer()));
        const { send, logged } = yield* harnessOf(routes, domain);
        const sent = yield* send("/v1/system/update", {
          headers: { authorization: "Bearer alo_x" },
        });
        assert.strictEqual(sent.status, 503);
        assert.deepInclude(sent.json, { service: "disk", detail: DISK_FAILED });
        assert.notProperty(sent.headers, "retry-after");
        const lines = yield* logged;
        const failed = lines.filter((line) => line.includes('"http.failed"'));
        assert.lengthOf(failed, 1);
        assert.include(failed[0], "disk I/O error");
        assert.notInclude(failed[0], "    at ", "no stack: anyone can ask");
      }),
    ).pipe(Effect.provide(TestStore.platform)),
  );

  it.effect("tells a disk failure from any other, whatever wraps it", () =>
    Effect.gen(function* () {
      const nowhere = yield* SqliteClient.make({
        filename: "/nonexistent/a.db",
        readonly: true,
      }).pipe(Effect.mapError(fromSqlError("open")), Effect.flip);
      assert.isTrue(nowhere._tag === "StoreError" && isDiskFailure(nowhere), nowhere._tag);
      const query = StoreError.make({ operation: "read", cause: new Error("no such table: a") });
      assert.isFalse(isDiskFailure(query));
    }).pipe(Effect.scoped, Effect.provide(Reactivity.layer)),
  );

  it.effect("names a refusal's text, never a fault's", () =>
    Effect.gen(function* () {
      const bodyOf = (status: number) => {
        const normalized = normalizeProblem(
          HttpServerResponse.text("at /srv/alloco/data: EACCES", { status }),
        );
        return normalized.body._tag === "Uint8Array"
          ? decodeBody(decoder.decode(normalized.body.body))
          : Effect.succeed<Record<string, unknown>>({});
      };
      const [refusal, fault, outage] = yield* Effect.forEach([404, 500, 503], bodyOf, {
        concurrency: 1,
      });
      assert.strictEqual(refusal?.["detail"], "at /srv/alloco/data: EACCES");
      assert.notProperty(fault, "detail");
      assert.notProperty(outage, "detail");
    }),
  );
});
