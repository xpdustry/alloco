import { Access } from "@alloco/contract";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { EXIT } from "./CliErrors.ts";
import { alloco, AT, CURSOR, IDS, node, nodeSettingsJson, personJson } from "./TestApi.ts";

const BOB = "per_01m83gn9e8ef7bz15dxksj99sw";
const CAROL = "per_01m83gn9e8ef7bz15dxksj99sx";
const SECRET = "s3cr3t-collector-token";

describe("cli/api system & people", () => {
  it.effect("manages people, whoami, and node settings", () =>
    Effect.gen(function* () {
      const peopleFake = node(({ method }) =>
        method === "GET"
          ? {
              status: 200,
              json: {
                cursor: CURSOR,
                people: [
                  personJson(IDS.person, "ada", Access.NODE_ADMIN_ROLE_ID),
                  personJson(BOB, "bob", IDS.role),
                  personJson(CAROL, "carol", null, true),
                ],
              },
            }
          : { status: method === "POST" ? 201 : 200, json: personJson(BOB, "bob", null) },
      );
      const listed = yield* alloco(["people", "list"], peopleFake);
      assert.match(
        listed.out[1] ?? "",
        new RegExp(`^${IDS.person}\\s+ada\\s+node admin\\s+no`, "u"),
      );
      assert.match(listed.out[2] ?? "", new RegExp(`^${BOB}\\s+bob\\s+${IDS.role}\\s+no`, "u"));
      assert.match(listed.out[3] ?? "", new RegExp(`^${CAROL}\\s+carol\\s+-\\s+yes`, "u"));

      const created = yield* alloco(
        ["people", "create", "--username", "bob", "--password-file", "-"],
        peopleFake,
        { stdin: "correct horse battery\n" },
      );
      assert.strictEqual(created.code, EXIT.ok);
      assert.strictEqual(
        (yield* alloco(["people", "update", BOB, "--disable"], peopleFake)).code,
        EXIT.ok,
      );
      assert.strictEqual(
        (yield* alloco(["people", "update", BOB, "--enable"], peopleFake)).code,
        EXIT.ok,
      );
      assert.deepStrictEqual(
        peopleFake.sent.slice(1).map(({ method, path, body }) => [method, path, body]),
        [
          ["POST", "/v1/people", { username: "bob", password: "correct horse battery" }],
          ["PATCH", `/v1/people/${BOB}`, { disabled: true }],
          ["PATCH", `/v1/people/${BOB}`, { disabled: false }],
        ],
      );
      assert.strictEqual((yield* alloco(["people", "update", BOB], peopleFake)).code, EXIT.invalid);
      assert.strictEqual(
        (yield* alloco(["people", "update", BOB, "--admin"], peopleFake)).code,
        EXIT.invalid,
      );

      for (const [followsOwner, nodeRights, expected] of [
        [true, ["console.read", "status.read", "node.read"], false],
        [false, ["console.read", "status.read"], true],
      ] as const) {
        const who = yield* alloco(
          ["auth", "whoami"],
          node(() => ({
            status: 200,
            json: {
              cursor: CURSOR,
              person: { id: IDS.person, username: "ada" },
              sessionId: null,
              tokenId: IDS.token,
              followsOwner,
              node: nodeRights,
              organisations: [],
              pins: { projects: [], files: [] },
            },
          })),
        );
        assert.include(who.out.join("\n"), `node:   ${nodeRights.join(", ")}`);
        assert.strictEqual(who.out.join("\n").includes("extend-url"), expected);
      }

      const settings = nodeSettingsJson();
      const settingsFake = node(({ method, path, body }) => {
        if (path === "/v1/system/settings" && method === "GET")
          return { status: 200, json: settings };
        if (path === "/v1/system/settings" && method === "PATCH") {
          return {
            status: 200,
            json: {
              ...settings,
              hasOtlpHeaders: true,
              gatewayMemoryMib: 2048,
              pendingRestart: ["otlpHeaders", "gatewayMemoryMib"],
              revision: 5,
              ...(typeof body === "object" && body !== null && "logLevel" in body
                ? { logLevel: body.logLevel }
                : {}),
            },
          };
        }
        if (path === "/v1/system/restart")
          return { status: 202, json: { restartId: "r1", containerId: "c1" } };
        return undefined;
      });
      const set = yield* alloco(
        [
          "system",
          "settings",
          "set",
          "--log-level",
          "debug",
          "--gateway-memory-mib",
          "2048",
          "--clear-node-name",
          "--otlp-headers-file",
          "-",
        ],
        settingsFake,
        { stdin: `Authorization=Bearer ${SECRET}\n` },
      );
      assert.strictEqual(set.code, EXIT.ok);
      assert.notInclude(set.out.join("\n"), SECRET);
      assert.match(
        set.out.join("\n"),
        /pending restart:\s+otlpHeaders, gatewayMemoryMib: apply with alloco system restart/u,
      );
      const restarted = yield* alloco(["system", "restart"], settingsFake);
      assert.include(restarted.out.join("\n"), "alloco system update status");

      for (const bad of [
        [],
        ["--node-name", "eu-1", "--clear-node-name"],
        ["--gateway-cpu-millis", "50"],
        ["--keep-system-backups", "0"],
        ["--log-level", "loud"],
      ]) {
        assert.strictEqual(
          (yield* alloco(["system", "settings", "set", ...bad], settingsFake)).code,
          EXIT.invalid,
        );
      }
    }),
  );

  it.effect("exports and verifies master.key with 0600 mode and no secret echo", () =>
    Effect.gen(function* () {
      const KEY = "ab".repeat(32);
      const FINGERPRINT = "cd".repeat(32);
      const STATUS = {
        fingerprint: FINGERPRINT,
        installationId: "ins_1",
        masterKeyBackedUpAt: null,
      };
      const fake = node(({ path }) =>
        path.endsWith("/export")
          ? { status: 200, json: { key: KEY, fingerprint: FINGERPRINT, installationId: "ins_1" } }
          : {
              status: 200,
              json: path.endsWith("/confirm") ? { ...STATUS, masterKeyBackedUpAt: AT } : STATUS,
            },
      );
      const fs = yield* FileSystem.FileSystem;
      const out = `${yield* fs.makeTempDirectoryScoped()}/master.key`;
      const runExport = (...argv: ReadonlyArray<string>) =>
        alloco(["system", "master-key", "export", ...argv], fake, { stdin: "hunter2 hunter2\n" });

      assert.strictEqual((yield* runExport("--password-file", "-")).code, EXIT.invalid);
      assert.strictEqual((yield* runExport("--show")).code, EXIT.invalid);
      assert.deepStrictEqual(fake.sent, []);

      const saved = yield* runExport("--out", out, "--password-file", "-");
      assert.strictEqual(saved.code, EXIT.ok);
      assert.notInclude([...saved.out, ...saved.err].join("\n"), KEY);
      const text = yield* fs.readFileString(out);
      assert.strictEqual(text, `${KEY}\n`);
      assert.strictEqual((yield* fs.stat(out)).mode & 0o777, 0o600);
      assert.strictEqual(
        (yield* runExport("--out", out, "--password-file", "-")).code,
        EXIT.failed,
      );
      assert.include((yield* runExport("--show", "--password-file", "-")).out.join("\n"), KEY);

      assert.include(
        (yield* alloco(["system", "master-key", "status"], fake)).out.join("\n"),
        "never confirmed",
      );
      assert.include(
        (yield* alloco(["system", "master-key", "verify", "--key-file", "-"], fake, {
          stdin: `${KEY}\n`,
        })).out.join("\n"),
        `confirmed ${AT}`,
      );
      assert.strictEqual(
        (yield* alloco(
          ["system", "master-key", "verify", "--fingerprint", FINGERPRINT.toUpperCase()],
          fake,
        )).code,
        EXIT.ok,
      );
      assert.strictEqual(
        (yield* alloco(["system", "master-key", "verify"], fake)).code,
        EXIT.invalid,
      );
    }).pipe(Effect.provide(BunServices.layer)),
  );
});
