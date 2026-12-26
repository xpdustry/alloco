import { Errors, TokenExtension } from "@alloco/contract";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";

import * as Calls from "./ApiCalls.ts";
import { EXIT } from "./CliErrors.ts";
import * as Settings from "./CliSettings.ts";
import * as Credentials from "./CredentialStore.ts";
import { parsed } from "./TestApi.ts";
import { capturing, exitCode } from "./TestOutput.ts";

/** What a refused call printed, and the code it ended with. */
const refused = Effect.fn("refused")(function* (
  error: object,
  json = false,
  hints: Calls.Hints = {},
) {
  const printed = capturing();
  const exit = yield* Calls.call(Effect.fail(error), hints).pipe(
    Effect.provideService(Console.Console, printed.console),
    Effect.provideService(Settings.Json, json),
    Effect.exit,
  );
  assert.isTrue(Exit.isFailure(exit));
  const code = exitCode(exit);
  return { code, out: printed.out, err: printed.err };
});

const UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";
const request = HttpClientRequest.get("http://127.0.0.1:4180/v1/me");
const statusError = (status: number, body: string) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.StatusCodeError({
      request,
      response: HttpClientResponse.fromWeb(
        request,
        new Response(body, { status, headers: { "content-type": "application/problem+json" } }),
      ),
    }),
  });

describe("cli/Calls", () => {
  it.effect("prints a problem's fields on stderr and ends with its status's code", () =>
    Effect.gen(function* () {
      const forbidden = yield* refused(
        Errors.Forbidden.make({
          missing: [
            { kind: "permission", permission: "power.control", scope: `unit:${UNIT}` },
            { kind: "permission", permission: "node.settings", scope: "node" },
            { kind: "membership", scope: "node" },
            { kind: "person" },
          ],
        }),
      );
      assert.strictEqual(forbidden.code, EXIT.denied);
      assert.deepStrictEqual(forbidden.out, []);
      assert.deepStrictEqual(forbidden.err, [
        "error: Permission denied (403)",
        `  missing: “Start, stop, restart and resolve alerts” (power.control) on server ${UNIT}`,
        "  missing: “Manage node settings, alerts, updates and backups” (node.settings) on the node",
        "  missing: membership in the node",
        "  missing: a person signed in, not a token",
        "  hint: Ask the token's owner to sign in and do this. Tokens cannot perform this action.",
      ]);
      const busy = yield* refused(Errors.Busy.make({ locks: ["unit:unt_x", "vol:vol_y"] }));
      assert.strictEqual(busy.code, EXIT.conflict);
      assert.include(busy.err, "  held by: unit:unt_x, vol:vol_y");
    }),
  );

  it.effect("adds the caller's hint for a status, on both outputs", () =>
    Effect.gen(function* () {
      const hints = { 403: "read the redacted status instead" };
      const forbidden = yield* refused(Errors.Forbidden.make({ missing: [] }), false, hints);
      assert.deepStrictEqual(forbidden.err, [
        "error: Permission denied (403)",
        "  hint: read the redacted status instead",
      ]);
      const json = yield* refused(Errors.Forbidden.make({ missing: [] }), true, hints);
      assert.include(json.out[0] ?? "", '"hint": "read the redacted status instead"');
      const other = yield* refused(Errors.Busy.make({ locks: [] }), false, hints);
      assert.notInclude(other.err.join("\n"), "hint");
    }),
  );

  it.effect("says who can lift a refusal that carries no link, before the command's own hint", () =>
    Effect.gen(function* () {
      const own = "read the redacted status instead";
      const problem = Errors.Forbidden.make({
        missing: [{ kind: "permission", permission: "power.control", scope: `unit:${UNIT}` }],
      });
      const byToken =
        "No approval link can add these here. If the token's owner holds them, the owner can add them to the token on their Account page. If not, ask someone who holds “Invite, change and remove members” there to give them to the owner first.";
      const human = yield* refused(problem, false, { 403: own });
      assert.deepStrictEqual(human.err.slice(2), [`  hint: ${byToken}`, `  hint: ${own}`]);
      const json = yield* parsed((yield* refused(problem, true, { 403: own })).out[0]);
      assert.nestedPropertyVal(json, "error.hint", `${byToken}\n${own}`);
      const person = yield* refused(problem).pipe(
        Effect.provideService(Settings.Resolved, { caller: "person" }),
      );
      assert.deepStrictEqual(person.err.slice(2), [
        "  hint: Ask someone who holds “Invite, change and remove members” there to give them to you.",
      ]);
      const wide = yield* refused(
        Errors.Forbidden.make({
          missing: Array.from({ length: TokenExtension.MAX_ADDITIONS + 1 }, (_, index) => ({
            kind: "permission" as const,
            permission: "power.control" as const,
            scope: `unit:unt_${String(index).padStart(26, "0")}` as const,
          })),
        }),
      );
      assert.match(
        wide.err.at(-1) ?? "",
        /^ {2}hint: That is more than one approval link carries/u,
      );
    }),
  );

  it.effect("ends a token's refusal with the link its owner opens to add what is missing", () =>
    Effect.gen(function* () {
      const extendUrl = `http://127.0.0.1:4180/account/tokens/tok_01m83gn9e8ef7bz15dxksj99sv?add=power.control%3A${UNIT}`;
      const problem = Errors.Forbidden.make({
        missing: [{ kind: "permission", permission: "power.control", scope: `unit:${UNIT}` }],
        extendUrl,
      });
      const human = yield* refused(problem);
      assert.strictEqual(human.code, EXIT.denied);
      assert.deepStrictEqual(human.err, [
        "error: Permission denied (403)",
        `  missing: “Start, stop, restart and resolve alerts” (power.control) on server ${UNIT}`,
        "  the token's owner can add it at:",
        extendUrl,
      ]);
      const json = yield* refused(problem, true);
      assert.strictEqual(json.code, EXIT.denied);
      const printed = yield* parsed(json.out[0]);
      assert.nestedPropertyVal(printed, "error.extendUrl", extendUrl);
    }),
  );

  it.effect("resolves a relative link against the node called, in text only", () =>
    Effect.gen(function* () {
      yield* Credentials.resolve.pipe(
        Effect.provideService(Settings.Server, Option.some("http://127.0.0.1:4180")),
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromEnvRecord({ HOME: "/nonexistent" })),
        ),
      );
      const link = `/account/tokens/tok_01m83gn9e8ef7bz15dxksj99sv?add=power.control%3A${UNIT}`;
      const problem = Errors.Forbidden.make({
        missing: [{ kind: "permission", permission: "power.control", scope: `unit:${UNIT}` }],
        extendUrl: link,
      });
      const human = yield* refused(problem);
      assert.strictEqual(human.err.at(-1), `http://127.0.0.1:4180${link}`);
      const json = yield* refused(problem, true);
      const printed = yield* parsed(json.out[0]);
      assert.nestedPropertyVal(printed, "error.extendUrl", link);
    }).pipe(Effect.provideService(Settings.Resolved, {}), Effect.provide(BunServices.layer)),
  );

  it.effect("prints the problem as JSON on stdout under --json", () =>
    Effect.gen(function* () {
      const conflict = yield* refused(
        Errors.Conflict.make({ code: "name_taken", detail: "a project is called that" }),
        true,
      );
      assert.strictEqual(conflict.code, EXIT.conflict);
      assert.deepStrictEqual(conflict.err, []);
      assert.include(conflict.out[0] ?? "", '"code": "name_taken"');
      assert.include(conflict.out[0] ?? "", '"status": 409');
    }),
  );

  it.effect("reads a status the endpoint never declared from its problem body", () =>
    Effect.gen(function* () {
      const misdirected = yield* refused(
        statusError(
          421,
          '{"type":"https://alloco.dev/problems/misdirected-request","title":"Unknown Host header","status":421}',
        ),
      );
      assert.strictEqual(misdirected.code, EXIT.invalid);
      assert.deepStrictEqual(misdirected.err, ["error: Unknown Host header (421)"]);
      const bare = yield* refused(statusError(502, "bad gateway"));
      assert.strictEqual(bare.code, EXIT.failed);
      assert.match(bare.err[0] ?? "", /^error: node returned HTTP 502 for GET /u);
    }),
  );

  it.effect("says what a request got wrong, and where, each on its own line", () =>
    Effect.gen(function* () {
      const bad = yield* refused(
        statusError(
          400,
          '{"title":"Bad Request","status":400,"detail":"Request validation failed","errors":[{"path":["ports",0,"protocol"],"message":"Expected \\"tcp\\" or \\"udp\\""}]}',
        ),
      );
      assert.strictEqual(bad.code, EXIT.invalid);
      assert.deepStrictEqual(bad.err, [
        "error: Bad Request (400)",
        "  detail: Request validation failed",
        '  Expected "tcp" or "udp" at ["ports"][0]["protocol"]',
      ]);
    }),
  );

  it.effect("says on a 401 which node a dropped login is for", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-calls-" });
      const config = ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({ HOME: home, ALLOCO_URL: "http://localhost:4180" }),
      );
      yield* Credentials.write({
        server: "http://127.0.0.1:4180",
        credential: { kind: "session", secret: "s3cret" },
      }).pipe(Effect.provide(config));
      yield* Credentials.resolve.pipe(
        Effect.provideService(Settings.Server, Option.none()),
        Effect.provide(config),
      );
      const unknown = yield* refused(
        statusError(401, '{"title":"Sign in or use a valid token","status":401}'),
      );
      assert.deepStrictEqual(unknown.err, [
        "error: Sign in or use a valid token (401)",
        "  note: your login is for http://127.0.0.1:4180; this command targets http://localhost:4180; sign in with: alloco auth login --server http://localhost:4180 --username NAME",
      ]);
      assert.notInclude(unknown.err.join("\n"), "s3cret");
    }).pipe(
      Effect.provideService(Settings.Resolved, {}),
      Effect.scoped,
      Effect.provide(BunServices.layer),
    ),
  );

  it.effect("ends 1 when the node cannot be reached or answers nonsense", () =>
    Effect.gen(function* () {
      const unreachable = yield* refused(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request }),
        }),
      );
      assert.strictEqual(unreachable.code, EXIT.failed);
      assert.match(unreachable.err[0] ?? "", /^error: cannot reach node: /u);
      const lost = yield* refused(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request: HttpClientRequest.post("http://127.0.0.1:4180/v1/projects/p/builds"),
          }),
        }),
      );
      assert.strictEqual(lost.code, EXIT.waitTimedOut);
      assert.match(lost.err[0] ?? "", /the change may have been made/u);
      const odd = yield* refused({ message: "Expected a string" });
      assert.strictEqual(odd.code, EXIT.failed);
      assert.match(odd.err[0] ?? "", /unreadable response from node: Expected a string$/u);
    }),
  );
});
