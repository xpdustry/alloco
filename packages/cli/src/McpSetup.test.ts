import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as Calls from "./ApiCalls.ts";
import { EXIT } from "./CliErrors.ts";
import { alloco, node } from "./TestApi.ts";

const SECRET = "tok-s3cret";
const POLL_KEY = "poll-s3cret";
const AT = "2026-12-06T12:00:00.000Z";
const PENDING = { status: "pending" };
const APPROVED = {
  status: "approved",
  created: {
    token: {
      id: "tok_k7m4t9",
      name: "agent",
      ownerId: "per_k7m4t9",
      grants: [],
      followsOwner: false,
      createdAt: AT,
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
    },
    secret: SECRET,
  },
};

const pairing = Effect.fn("pairing")(function* (...outcomes: ReadonlyArray<object>) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-pairing-" });
  let asked = 0;
  const fake = node(({ path }) => {
    if (!path.endsWith("/claim")) {
      return { status: 201, json: { code: "ABCD-EFGH", pollKey: POLL_KEY, expiresAt: AT } };
    }
    asked += 1;
    return { status: 200, json: outcomes[Math.min(asked, outcomes.length) - 1] };
  });
  const argv = ["setup", "--url", "https://alloco.example"];
  const ran = yield* alloco(argv, fake, {
    env: { ALLOCO_CONFIG_DIR: `${home}/alloco` },
  }).pipe(Effect.provideService(Calls.PollInterval, "1 millis"));
  const file = `${home}/alloco/config.json`;
  const stored = (yield* fs.exists(file)) ? yield* fs.readFileString(file) : "";
  return { ...ran, stored, headers: fake.headers };
});

describe("mcp setup", () => {
  it.live("shows the code, waits, and stores the token without printing it", () =>
    Effect.gen(function* () {
      const ran = yield* pairing(PENDING, APPROVED);
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      assert.include(ran.err.join("\n"), "ABCD-EFGH");
      assert.include(ran.stored, `"server":"https://alloco.example"`);
      assert.include(ran.stored, SECRET);
      const printed = [...ran.out, ...ran.err].join("\n");
      assert.notInclude(printed, SECRET);
      assert.notInclude(printed, POLL_KEY);
      assert.isTrue(ran.headers.every((sent) => sent["authorization"] === undefined));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live("stores nothing when the person denies it", () =>
    Effect.gen(function* () {
      const ran = yield* pairing({ status: "denied" });
      assert.deepStrictEqual([ran.code, ran.stored], [EXIT.denied, ""]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
