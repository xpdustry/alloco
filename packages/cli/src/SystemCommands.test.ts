import { Access } from "@alloco/contract";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { EXIT } from "./CliErrors.ts";
import { alloco, CURSOR, node } from "./TestApi.ts";

const ADA = "per_01m83gn9e8ef7bz15dxksj99sv";
const BOB = "per_01m83gn9e8ef7bz15dxksj99sw";
const CAROL = "per_01m83gn9e8ef7bz15dxksj99sx";
const CUSTOM = "rol_01m83gn9e8ef7bz15dxksj99sv";
const AT = "2026-11-23T10:00:00.000Z";

const person = (id: string, username: string, roleId: string | null, disabled = false) => ({
  id,
  username,
  nodeMembership: roleId === null ? null : { id: "mem_01m83gn9e8ef7bz15dxksj99sv", roleId },
  disabled,
  createdAt: AT,
  activeSessionCount: 1,
});

const ADA_WIRE = person(ADA, "ada", Access.NODE_ADMIN_ROLE_ID);

const fakeNode = () =>
  node(({ method }) => {
    if (method === "GET") {
      return {
        status: 200,
        json: {
          cursor: CURSOR,
          people: [ADA_WIRE, person(BOB, "bob", CUSTOM), person(CAROL, "carol", null, true)],
        },
      };
    }
    return { status: method === "POST" ? 201 : 200, json: person(BOB, "bob", null) };
  });

describe("cli/api people", () => {
  it.effect("lists the role each person holds on the node, by name when it is built in", () =>
    Effect.gen(function* () {
      const listed = yield* alloco(["people", "list"], fakeNode());
      assert.strictEqual(listed.code, EXIT.ok);
      const [header, ada, bob, carol] = listed.out;
      assert.match(header ?? "", /^PERSON\s+USERNAME\s+NODE ROLE\s+DISABLED/u);
      assert.match(ada ?? "", new RegExp(`^${ADA}\\s+ada\\s+node admin\\s+no`, "u"));
      assert.match(bob ?? "", new RegExp(`^${BOB}\\s+bob\\s+${CUSTOM}\\s+no`, "u"));
      assert.match(carol ?? "", new RegExp(`^${CAROL}\\s+carol\\s+-\\s+yes`, "u"));
    }),
  );

  it.effect("creates with a username and password only, and updates only enable or disable", () =>
    Effect.gen(function* () {
      const fake = fakeNode();
      const created = yield* alloco(
        ["people", "create", "--username", "bob", "--password-file", "-"],
        fake,
        { stdin: "correct horse battery\n" },
      );
      assert.strictEqual(created.code, EXIT.ok);
      const disabled = yield* alloco(["people", "update", BOB, "--disable"], fake);
      assert.strictEqual(disabled.code, EXIT.ok);
      const enabled = yield* alloco(["people", "update", BOB, "--enable"], fake);
      assert.strictEqual(enabled.code, EXIT.ok);
      assert.deepStrictEqual(
        fake.sent.map(({ method, path, body }) => [method, path, body]),
        [
          ["POST", "/v1/people", { username: "bob", password: "correct horse battery" }],
          ["PATCH", `/v1/people/${BOB}`, { disabled: true }],
          ["PATCH", `/v1/people/${BOB}`, { disabled: false }],
        ],
      );
      const nothing = yield* alloco(["people", "update", BOB], fake);
      assert.strictEqual(nothing.code, EXIT.invalid);
      const admin = yield* alloco(["people", "update", BOB, "--admin"], fake);
      assert.strictEqual(admin.code, EXIT.invalid);
      assert.strictEqual(fake.sent.length, 3);
    }),
  );

  it.effect("whoami shows what the credential holds on the node", () =>
    Effect.gen(function* () {
      const fake = node(() => ({
        status: 200,
        json: {
          cursor: CURSOR,
          person: { id: ADA, username: "ada" },
          sessionId: null,
          tokenId: "tok_01m83gn9e8ef7bz15dxksj99sv",
          followsOwner: false,
          node: ["console.read", "status.read", "node.read"],
          organisations: [],
          pins: { projects: [], files: [] },
        },
      }));
      const ran = yield* alloco(["auth", "whoami"], fake);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.include(ran.out.join("\n"), "node:   console.read, status.read, node.read");
    }),
  );

  it.effect("whoami never offers to extend a token that already has its owner's account", () =>
    Effect.gen(function* () {
      const TOKEN = "tok_01m83gn9e8ef7bz15dxksj99sv";
      const asking = (followsOwner: boolean) =>
        node(() => ({
          status: 200,
          json: {
            cursor: CURSOR,
            person: { id: ADA, username: "ada" },
            sessionId: null,
            tokenId: TOKEN,
            followsOwner,
            node: ["console.read", "status.read"],
            organisations: [],
            pins: { projects: [], files: [] },
          },
        }));
      const account = yield* alloco(["auth", "whoami"], asking(true));
      assert.include(account.out.join("\n"), `via:    token ${TOKEN} (same as your account)`);
      assert.notInclude(account.out.join("\n"), "extend-url");
      const scoped = yield* alloco(["auth", "whoami"], asking(false));
      assert.include(scoped.out.join("\n"), "extend-url");
    }),
  );
});

describe("cli/api node settings", () => {
  const SECRET = "s3cr3t-collector-token";
  const SETTINGS = {
    logLevel: "info",
    keepSystemBackups: 7,
    systemBackupS3: null,
    nodeName: null,
    hostName: "host-1",
    otlpEndpoint: null,
    hasOtlpHeaders: false,
    gatewayCpuMillis: 2000,
    gatewayMemoryMib: 1024,
    pendingRestart: [],
    restart: { supported: true, unsupportedReason: null },
    host: { cpuMillis: 4000, memoryMib: 8192 },
    revision: 4,
  };

  const settingsNode = () =>
    node(({ method, path, body }) => {
      if (path === "/v1/system/settings" && method === "GET")
        return { status: 200, json: SETTINGS };
      if (path === "/v1/system/settings" && method === "PATCH") {
        return {
          status: 200,
          json: {
            ...SETTINGS,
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
      if (path === "/v1/system/restart") {
        return { status: 202, json: { restartId: "r1", containerId: "c1" } };
      }
      return undefined;
    });

  it.effect(
    "changes only the settings named, reading the headers from stdin, never echoing them",
    () =>
      Effect.gen(function* () {
        const fake = settingsNode();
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
          fake,
          { stdin: `Authorization=Bearer ${SECRET}\n` },
        );
        assert.strictEqual(set.code, EXIT.ok, set.err.join("\n"));
        assert.deepStrictEqual(
          fake.sent.map(({ method, path, body }) => [method, path, body]),
          [
            ["GET", "/v1/system/settings", undefined],
            [
              "PATCH",
              "/v1/system/settings",
              {
                revision: 4,
                logLevel: "debug",
                nodeName: null,
                otlpHeaders: `Authorization=Bearer ${SECRET}`,
                gatewayMemoryMib: 2048,
              },
            ],
          ],
        );
        const out = set.out.join("\n");
        assert.notInclude(out, SECRET);
        assert.match(out, /otlp headers:\s+set \(applies on restart\)/u);
        assert.match(
          out,
          /pending restart:\s+otlpHeaders, gatewayMemoryMib: apply with alloco system restart/u,
        );
      }),
  );

  it.effect("refuses nothing to change, both a value and its clear, and limits out of range", () =>
    Effect.gen(function* () {
      const fake = settingsNode();
      for (const argv of [
        [],
        ["--node-name", "eu-1", "--clear-node-name"],
        ["--gateway-cpu-millis", "50"],
        ["--keep-system-backups", "0"],
        ["--log-level", "loud"],
      ]) {
        const refused = yield* alloco(["system", "settings", "set", ...argv], fake);
        assert.strictEqual(refused.code, EXIT.invalid, argv.join(" "));
      }
      assert.deepStrictEqual(fake.sent, []);
    }),
  );

  it.effect("restarts the node through the API and says how to follow it", () =>
    Effect.gen(function* () {
      const fake = settingsNode();
      const restarted = yield* alloco(["system", "restart"], fake);
      assert.strictEqual(restarted.code, EXIT.ok);
      assert.deepStrictEqual(
        fake.sent.map(({ method, path }) => [method, path]),
        [["POST", "/v1/system/restart"]],
      );
      assert.include(restarted.out.join("\n"), "alloco system update status");
    }),
  );
});

describe("cli/api master key", () => {
  const KEY = "ab".repeat(32);
  const FINGERPRINT = "cd".repeat(32);
  const STATUS = { fingerprint: FINGERPRINT, installationId: "ins_1", masterKeyBackedUpAt: null };
  const keyNode = () =>
    node(({ path }) =>
      path.endsWith("/export")
        ? { status: 200, json: { key: KEY, fingerprint: FINGERPRINT, installationId: "ins_1" } }
        : {
            status: 200,
            json: path.endsWith("/confirm") ? { ...STATUS, masterKeyBackedUpAt: AT } : STATUS,
          },
    );

  it.effect("exports the key only where asked to, behind the password", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const out = `${yield* fs.makeTempDirectoryScoped()}/master.key`;
      const fake = keyNode();
      const run = (...argv: ReadonlyArray<string>) =>
        alloco(["system", "master-key", "export", ...argv], fake, { stdin: "hunter2 hunter2\n" });
      const vague = yield* run("--password-file", "-");
      assert.strictEqual(vague.code, EXIT.invalid);
      const unasked = yield* run("--show");
      assert.strictEqual(unasked.code, EXIT.invalid, "no terminal to ask the password on");
      assert.deepStrictEqual(fake.sent, []);

      const saved = yield* run("--out", out, "--password-file", "-");
      assert.strictEqual(saved.code, EXIT.ok, saved.err.join("\n"));
      assert.deepStrictEqual(
        fake.sent.map(({ path, body }) => [path, body]),
        [["/v1/system/master-key/export", { password: "hunter2 hunter2" }]],
      );
      assert.notInclude([...saved.out, ...saved.err].join("\n"), KEY);
      const text = yield* fs.readFileString(out);
      assert.strictEqual(text, `${KEY}\n`);
      assert.strictEqual((yield* fs.stat(out)).mode & 0o777, 0o600);
      const again = yield* run("--out", out, "--password-file", "-");
      assert.strictEqual(again.code, EXIT.failed, "never writes over a file");

      const shown = yield* run("--show", "--password-file", "-");
      assert.include(shown.out.join("\n"), KEY);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("confirms a saved copy by the key or its fingerprint, and shows no key in status", () =>
    Effect.gen(function* () {
      const fake = keyNode();
      const status = yield* alloco(["system", "master-key", "status"], fake);
      assert.include(status.out.join("\n"), "never confirmed");
      const verify = ["system", "master-key", "verify"];
      const byKey = yield* alloco([...verify, "--key-file", "-"], fake, { stdin: `${KEY}\n` });
      assert.strictEqual(byKey.code, EXIT.ok, byKey.err.join("\n"));
      assert.include(byKey.out.join("\n"), `confirmed ${AT}`);
      const byPrint = yield* alloco([...verify, "--fingerprint", FINGERPRINT.toUpperCase()], fake);
      assert.strictEqual(byPrint.code, EXIT.ok, byPrint.err.join("\n"));
      const neither = yield* alloco(verify, fake);
      assert.strictEqual(neither.code, EXIT.invalid);
      assert.deepStrictEqual(
        fake.sent.slice(1).map(({ path, body }) => [path, body]),
        [
          ["/v1/system/master-key/confirm", { key: KEY }],
          ["/v1/system/master-key/confirm", { fingerprint: FINGERPRINT }],
        ],
      );
    }),
  );
});
