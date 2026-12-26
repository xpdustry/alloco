/** `variable set --dotenv`: every variable of a file in one change, keys said, values never. */
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { EXIT } from "./CliErrors.ts";
import { alloco, CURSOR, node, parsed, UNIT } from "./TestApi.ts";

const VARIABLES = `/v1/units/${UNIT}/variables`;

const variable = (key: string, revision: number, kind: "value" | "secret" = "value") => ({
  id: "var_01m83gn9e8ef7bz15dxksj99sv",
  key,
  kind,
  value: kind === "secret" ? null : "old",
  revision,
  createdAt: "2026-12-06T12:00:00.000Z",
});

/** A unit that holds `HOST` already, at revision 3, and `TOKEN`, a secret at revision 7. */
const holding = () =>
  node(({ method, path }) => {
    if (path !== VARIABLES) return undefined;
    return method === "GET"
      ? {
          status: 200,
          json: {
            cursor: CURSOR,
            variables: [variable("HOST", 3), variable("TOKEN", 7, "secret")],
          },
        }
      : { status: 200, json: [variable("HOST", 4), variable("PASSWORD", 1)] };
  });

const edits = (fake: ReturnType<typeof holding>) =>
  fake.sent.find((one) => one.method === "POST")?.body;

const SET = ["variable", "set", "--unit", UNIT, "--dotenv"];

it.effect("variable list says which secrets output does not mask", () =>
  Effect.gen(function* () {
    const pin = { ...variable("PIN", 1, "secret"), unmasked: "short" };
    const bundle = { ...variable("TLS", 1, "secret"), unmasked: "long" };
    const fake = node(({ path }) =>
      path === VARIABLES
        ? {
            status: 200,
            json: { cursor: CURSOR, variables: [pin, variable("TOKEN", 7, "secret"), bundle] },
          }
        : undefined,
    );
    const ran = yield* alloco(["variable", "list", "--unit", UNIT], fake);
    const [, first, second, third] = ran.out.join("\n").split("\n");
    assert.include(first, "(secret, too short or simple to mask in output)");
    assert.include(third, "(secret, too long to mask in every form in output)");
    assert.match(second ?? "", /TOKEN +secret +\(secret\) /u);
  }).pipe(Effect.provide(BunServices.layer)),
);

describe("cli/api variable set --dotenv", () => {
  it.effect("sets every variable of the file in one request, saying keys only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(`${dir}/.env`, 'HOST=db.local\r\nPASSWORD="s3cret"\r\n');
      const fake = holding();
      const ran = yield* alloco([...SET, `${dir}/.env`, "--secret"], fake);
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      assert.deepStrictEqual(ran.out, ["set HOST, PASSWORD"]);
      assert.notInclude([...ran.out, ...ran.err].join("\n"), "s3cret");
      const posts = fake.sent.filter((one) => one.method === "POST");
      assert.lengthOf(posts, 1, "one change: all or none");
      assert.deepStrictEqual(posts[0]?.body, {
        edits: [
          { op: "set", key: "HOST", kind: "secret", value: "db.local", revision: 3 },
          { op: "set", key: "PASSWORD", kind: "secret", value: "s3cret", revision: null },
        ],
      });
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("reads stdin for -, and plain values without --secret", () =>
    Effect.gen(function* () {
      const fake = holding();
      const ran = yield* alloco([...SET, "-", "--json"], fake, { stdin: "﻿HOST=a\n" });
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      const answer = yield* parsed(ran.out.join(""));
      assert.deepStrictEqual(answer, { set: ["HOST"], keptSecret: [] });
      const post = fake.sent.find((one) => one.method === "POST");
      assert.deepNestedInclude(post?.body, { "edits[0].kind": "value", "edits[0].value": "a" });
    }),
  );

  it.effect("sends nothing for a file it cannot take, naming the line only", () =>
    Effect.gen(function* () {
      const fake = holding();
      const bad = yield* alloco([...SET, "-"], fake, { stdin: "A=1\nA=s3cret\n" });
      assert.strictEqual(bad.code, EXIT.invalid);
      assert.include(bad.err, "error: --dotenv: line 2 sets the same name as line 1");
      assert.notInclude(bad.err.join("\n"), "s3cret");
      const empty = yield* alloco([...SET, "-"], fake, { stdin: "" });
      assert.include(empty.err, "error: --dotenv: the file sets no variables");
      const both = yield* alloco([...SET, "-", "KEY"], fake, { stdin: "A=1\n" });
      assert.strictEqual(both.code, EXIT.invalid);
      assert.include(both.err.join("\n"), "pass no KEY, value or --revision with it");
      assert.deepStrictEqual(fake.sent, []);
    }),
  );

  it.effect("keeps a secret a secret without --secret, and says so", () =>
    Effect.gen(function* () {
      const fake = holding();
      const ran = yield* alloco([...SET, "-"], fake, { stdin: "HOST=a\nTOKEN=s3cret\n" });
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      assert.deepStrictEqual(ran.out, [
        "set HOST, TOKEN",
        "kept TOKEN secret, as before; delete one first to store it as a plain value",
      ]);
      assert.deepStrictEqual(edits(fake), {
        edits: [
          { op: "set", key: "HOST", kind: "value", value: "a", revision: 3 },
          { op: "set", key: "TOKEN", kind: "secret", value: "s3cret", revision: 7 },
        ],
      });
    }),
  );
});

describe("cli/api variable set", () => {
  const SET_ONE = ["variable", "set", "--unit", UNIT];

  it.effect("keeps a secret a secret without --secret, and says so", () =>
    Effect.gen(function* () {
      const fake = holding();
      const ran = yield* alloco([...SET_ONE, "TOKEN", "--value-file", "-"], fake, {
        stdin: "s3cret",
      });
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      assert.include(
        ran.err,
        "note: TOKEN stays a secret, as before; delete it first to store it as a plain value",
      );
      assert.deepNestedInclude(edits(fake), { "edits[0].kind": "secret", "edits[0].revision": 7 });
      const plain = holding();
      yield* alloco([...SET_ONE, "HOST", "b"], plain);
      assert.deepNestedInclude(edits(plain), { "edits[0].kind": "value", "edits[0].revision": 3 });
    }),
  );

  it.effect("refuses a secret's new value on the command line, sending no change", () =>
    Effect.gen(function* () {
      const fake = holding();
      const ran = yield* alloco([...SET_ONE, "TOKEN", "s3cret"], fake);
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.include(ran.err.join("\n"), "TOKEN is a secret, which never goes on the command line");
      assert.notInclude(ran.err.join("\n"), "s3cret");
      assert.isUndefined(edits(fake));
    }),
  );

  it.effect("refuses a value too long before sending it", () =>
    Effect.gen(function* () {
      const fake = holding();
      const ran = yield* alloco([...SET_ONE, "BIG", "--value-file", "-"], fake, {
        stdin: "x".repeat(65_537),
      });
      assert.strictEqual(ran.code, EXIT.invalid, ran.err.join("\n"));
      assert.include(ran.err, "error: the value of BIG is longer than 65,536 characters");
      assert.deepStrictEqual(fake.sent, []);
    }),
  );
});
