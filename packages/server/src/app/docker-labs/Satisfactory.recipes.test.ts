/**
 * Satisfactory shipped recipe against live SteamCMD (`pnpm test:recipes`).
 * Isolated in its own file so its 3 GiB install and 8 GiB memory limit get a dedicated shard in CI
 * without contending with the lighter recipes.
 */
import type { Catalog } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { jsonText } from "#api/TestHttp.ts";
import * as TestStore from "#store/TestStore.ts";

import * as Lab from "./Lab.ts";
import * as Shipped from "./Shipped.ts";

const GiB = 1024 * 1024 * 1024;

/** One call of Satisfactory's HTTPS API on 127.0.0.1:7777: `FUNCTION DATA [TOKEN]`. */
const SATISFACTORY_API = String.raw`
import json, ssl, sys, time, urllib.error, urllib.request
function, data = sys.argv[1], json.loads(sys.argv[2])
headers = {"Content-Type": "application/json"}
if len(sys.argv) > 3:
    headers["Authorization"] = "Bearer " + sys.argv[3]
request = urllib.request.Request(
    "https://127.0.0.1:7777/api/v1",
    data=json.dumps({"function": function, "data": data}).encode(),
    headers=headers,
)
# The server makes up its own certificate.
context = ssl._create_unverified_context()
# Loading a game, the server stops answering for a while: wait for it, never for a refusal.
deadline = time.time() + 90
while True:
    try:
        with urllib.request.urlopen(request, context=context, timeout=60) as response:
            print(response.read().decode() or "{}")
        break
    except urllib.error.HTTPError as refused:
        print(refused.read().decode() or "{}")
        break
    except OSError:
        if time.time() > deadline:
            raise
        time.sleep(2)
`;

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const Signed = Schema.Struct({ data: Schema.Struct({ authenticationToken: Schema.String }) });
const signedOf = Schema.decodeUnknownOption(Signed);

const State = Schema.Struct({
  data: Schema.Struct({ serverGameState: Schema.Struct({ activeSessionName: Schema.String }) }),
});
const decodeState = Schema.decodeUnknownEffect(State);

/** What Satisfactory's API answers `fn` with `data`, as `token` when given. */
const api = Effect.fn("Satisfactory.api")(function* (
  container: string,
  fn: string,
  data: object = {},
  token?: string,
) {
  const json = yield* Lab.encodeJson(data);
  const said = yield* Lab.besideServer(container, SATISFACTORY_API, [
    fn,
    json,
    ...(token === undefined ? [] : [token]),
  ]);
  return yield* decodeJson(said);
});

/** The token an answer gives, if it gives one. */
const tokenOf = (answer: unknown) =>
  Option.getOrUndefined(Option.map(signedOf(answer), (signed) => signed.data.authenticationToken));

/** Players reach the game on 31007 over UDP and TCP alike, and its reliable port on 31008. */
const SATISFACTORY_PORTS: ReadonlyArray<Catalog.PortCreate> = [
  { containerPort: 7777, protocol: "udp", hostPort: 31_007 },
  { containerPort: 7777, protocol: "tcp", hostPort: 31_007 },
  { containerPort: 8888, protocol: "tcp", hostPort: 31_008 },
];

/**
 * Satisfactory's lightweight query on its UDP port, in hex: magic F6D5, "poll server state",
 * protocol 1, a cookie, and the terminator. The server answers with its state.
 */
const SATISFACTORY_POLL = "d5f60001010203040506070801";

const satisfactory = () =>
  Shipped.live(() =>
    Effect.gen(function* () {
      const made = yield* Shipped.madeFrom("satisfactory", {
        ports: SATISFACTORY_PORTS,
        capGiB: 12,
        within: "15 minutes",
      });
      const { scene, unit } = made;
      // A second one keeping its reliable port private is refused before it installs anything.
      const revision = yield* Shipped.seededRevision(scene, "satisfactory");
      const refused = yield* scene.send(`/v1/projects/${scene.project.id}/units`, {
        method: "POST",
        cookie: scene.cookie,
        json: {
          name: "private",
          kind: "game",
          recipeRevisionId: revision,
          ports: [
            { containerPort: 7777, protocol: "udp", hostPort: 31_017 },
            { containerPort: 7777, protocol: "tcp", hostPort: 31_017 },
            { containerPort: 8888, protocol: "tcp" },
          ],
          mounts: [{ create: { name: "private-data", capBytes: GiB }, target: "/data" }],
          start: true,
        },
      });
      const said = yield* jsonText(refused.json);
      assert.strictEqual(refused.status, 422, said);
      assert.include(said, "needs its reliable port (8888/tcp) published");
      let container = yield* Lab.serverOf(unit.id);
      const started = yield* Lab.docker(["logs", container]);
      assert.include(
        started,
        "-ExternalReliablePort=31008",
        "the published port reached its start",
      );
      const health = yield* api(container, "HealthCheck", { ClientCustomData: "" });
      assert.deepInclude(health, { data: { health: "healthy", serverCustomData: "" } });

      // Claim it and start a game, as the Server Manager does.
      const password = "factory-Admin-4b2a";
      const unclaimed = yield* api(container, "PasswordlessLogin", {
        MinimumPrivilegeLevel: "InitialAdmin",
      });
      const initial = tokenOf(unclaimed);
      assert.isDefined(initial, "an unclaimed server lets the first player in");
      const claimed = yield* api(
        container,
        "ClaimServer",
        { ServerName: "alloco", AdminPassword: password },
        initial,
      );
      const admin = tokenOf(claimed);
      assert.isDefined(admin, "claimed");
      yield* api(container, "CreateNewGame", { NewGameData: { SessionName: "alloco" } }, admin);
      yield* api(container, "SaveGame", { SaveName: "alloco" }, admin);
      // The reliable port opens with a game, and says which port players are sent to.
      yield* Lab.eventually(
        Effect.filterOrFail(
          Lab.docker(["logs", container]),
          (logs) => /LogReliableMessaging:.*\b31008\b/u.test(logs),
          (logs) =>
            `not told its public port yet: ${Arr.join(
              Arr.filter(Str.split(logs, "\n"), (line) => /Command Line|LogReliable/u.test(line)),
              " | ",
            )}`,
        ),
        { within: "2 minutes", every: "500 millis" },
      );
      // With a game loaded every port listens: the reliable one only then. It closes a client that
      // does not speak its protocol, beside the server too, so a cut would look the same there;
      // 7777 over TCP and UDP, which hold and answer, prove the path IPv6 clients take.
      yield* Shipped.reachedFromOutside(scene, unit.id, {
        udp: { 7777: SATISFACTORY_POLL },
        unproven: { 8888: "closes a client that does not speak its protocol, as beside it" },
      });

      const run = yield* Shipped.stoppedRun(scene, unit.id);
      assert.include(run.logs, "RequestExit(bForce=false", "asked to exit, not killed");
      Shipped.exitedCleanly(run, "130");

      const signedIn = Effect.fn("signedIn")(function* (at: string) {
        const signed = yield* api(at, "PasswordLogin", {
          MinimumPrivilegeLevel: "Administrator",
          Password: password,
        });
        const token = tokenOf(signed);
        assert.isDefined(token, "the claim outlived the stop");
        const answer = yield* api(at, "QueryServerState", {}, token);
        const state = yield* decodeState(answer);
        assert.strictEqual(state.data.serverGameState.activeSessionName, "alloco", "the game too");
      });
      container = yield* Shipped.startedAgain(made);
      yield* signedIn(container);
      const wrong = yield* api(container, "PasswordLogin", {
        MinimumPrivilegeLevel: "Administrator",
        Password: "wrong",
      });
      assert.isUndefined(tokenOf(wrong), "a wrong password is refused");
      container = yield* Shipped.updated(made);
      yield* signedIn(container);
      yield* Lab.noLockOrderViolations;
    }),
  );

layer(TestStore.platform, { excludeTestServices: true })("Satisfactory recipe", (it) => {
  it.effect(
    "Satisfactory tells players its public port and keeps its claim and game",
    satisfactory,
  );
});
