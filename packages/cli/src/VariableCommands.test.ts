import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { EXIT } from "./CliErrors.ts";
import { alloco, CURSOR, node, parsed, UNIT } from "./TestApi.ts";

const variable = (key: string, kind: string, revision: number) => ({
  id: "var_k7m4t9",
  key,
  kind,
  value: kind === "secret" ? null : "old",
  revision,
  createdAt: "2026-12-06T12:00:00.000Z",
});
const HELD = [variable("PLAIN", "value", 3), variable("HIDDEN", "secret", 4)];

const change = (argv: ReadonlyArray<string>, stdin = "") => {
  const fake = node(({ method }) => ({
    status: 200,
    json: method === "GET" ? { cursor: CURSOR, variables: HELD } : HELD,
  }));
  return Effect.map(alloco(["variable", ...argv, "--unit", UNIT], fake, { stdin }), (ran) => ({
    ...ran,
    body: ran.sent.find(({ method }) => method === "POST")?.body,
  }));
};

const setting = (key: string, value: string, kind: string, revision: number | null) => ({
  op: "set",
  key,
  kind,
  value,
  revision,
});

describe("variable set", () => {
  it.effect.each([
    [["set", "PLAIN", "new"], [setting("PLAIN", "new", "value", 3)]],
    [["set", "PLAIN", "new", "--revision", "2"], [setting("PLAIN", "new", "value", 2)]],
    [["set", "HIDDEN", "--value-file", "-"], [setting("HIDDEN", "A=1\nB=2", "secret", 4)]],
    [["set", "HIDDEN", "--generate"], [{ op: "generate", key: "HIDDEN", revision: null }]],
    [
      ["set", "--dotenv", "-", "--secret"],
      [setting("A", "1", "secret", null), setting("B", "2", "secret", null)],
    ],
    [["delete", "HIDDEN"], [{ op: "remove", key: "HIDDEN", revision: 4 }]],
  ] as const)("%j sends one change on the revision it read", ([argv, edits]) =>
    Effect.gen(function* () {
      const ran = yield* change(argv, "A=1\nB=2\n");
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      assert.deepStrictEqual(ran.body, { edits });
    }),
  );

  it.effect("says the keys it set and never a value", () =>
    Effect.gen(function* () {
      const ran = yield* change(["set", "--dotenv", "-", "--json"], "A=hunter2\nHIDDEN='x'\n");
      const answered = yield* parsed(ran.out[0]);
      assert.deepStrictEqual(answered, { set: ["A", "HIDDEN"] });
      assert.deepStrictEqual(ran.body, {
        edits: [setting("A", "hunter2", "value", null), setting("HIDDEN", "x", "secret", 4)],
      });
    }),
  );

  it.effect("stores what a .env file says, comments and escapes read as other tools do", () =>
    Effect.gen(function* () {
      const file = String.raw`# a

export A=one#two # b
B="x
y\t\"z\\" # c
C='$HOME \n#'
D=
E = a'b=c `;
      const ran = yield* change(["set", "--dotenv", "-"], file.replaceAll("\n", "\r\n"));
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      assert.deepStrictEqual(ran.body, {
        edits: [
          setting("A", "one#two", "value", null),
          setting("B", 'x\ny\t"z\\', "value", null),
          setting("C", "$HOME \\n#", "value", null),
          setting("D", "", "value", null),
          setting("E", "a'b=c", "value", null),
        ],
      });
    }),
  );

  it.effect.each([
    "TOKEN hunter2",
    "1BAD=hunter2",
    "A=hunter2",
    "B=#hunter2",
    "B=hunter2$C",
    'B="hunter2$C"',
    'B="hunter2\\d"',
    "B='hunter2",
    "B='hunter2'x",
    "B=hunter2\rC=1",
    "B=hunter2\uFFFD",
    'B=\u00A0"hunter2"',
    "B=hunter2\u00A0",
  ])("refuses %j by its line, and never quotes it", (line) =>
    Effect.gen(function* () {
      const ran = yield* change(["set", "--dotenv", "-"], `A="1\n2"\n${line}\n`);
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.include(ran.err[0], "--dotenv: line 3: ");
      assert.notInclude(ran.err.join("\n"), "hunter2");
      assert.isUndefined(ran.body);
    }),
  );

  it.effect.each([
    [Array.from({ length: 257 }, (_, at) => `K${at}=hunter2`).join("\n"), "sets 257 variables"],
    [`A=1\nB=${"hunter2".repeat(10_000)}`, "B: a value takes up to 65,536 characters"],
  ])("refuses a file the node would not take, before it sends anything", ([file, message]) =>
    Effect.gen(function* () {
      const ran = yield* change(["set", "--dotenv", "-"], file);
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.include(ran.err[0], message);
      assert.notInclude(ran.err.join("\n"), "hunter2");
      assert.lengthOf(ran.sent, 0);
    }),
  );

  it.effect.each([
    [["set", "HIDDEN", "typed"], "a secret never goes on the command line"],
    [["set", "PLAIN"], "pass one of VALUE"],
    [["set", "PLAIN", "a", "--generate"], "pass one of VALUE"],
    [["set", "PLAIN", "--dotenv", "-"], "without one"],
    [["set", "1BAD", "a"], "a KEY takes letters"],
    [["set", "--dotenv", "-"], "--dotenv"],
    [["delete", "GONE"], "there is no variable GONE"],
  ] as const)("%j changes nothing", ([argv, message]) =>
    Effect.gen(function* () {
      const ran = yield* change(argv);
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.include(ran.err[0], message);
      assert.isUndefined(ran.body);
    }),
  );
});
