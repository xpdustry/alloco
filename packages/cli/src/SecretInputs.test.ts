/** A secret comes from a file, stdin, a variable or a prompt, and is never printed. */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { EXIT } from "./CliErrors.ts";
import { alloco, BUILD, CURSOR, node, OPERATION, PROJECT, UNIT } from "./TestApi.ts";

const SECRET = "hunter2abc";

const taking = () =>
  node(({ method }) =>
    method === "GET"
      ? {
          status: 200,
          json: { cursor: CURSOR, variables: [], username: "a", hasCredential: false, revision: 1 },
        }
      : { status: 200, json: { finishedAt: "x", operationId: OPERATION, buildId: BUILD } },
  );

const HUB = "system docker-hub set --username a";
const PASSWORD = "people create --username bob";
const VARIABLE = `variable set --unit ${UNIT} KEY`;
const BUILDS = `build create --project ${PROJECT} --repository https://git.test/a.git --ref main`;

describe("secrets", () => {
  it.effect.each([
    [`${HUB} --token-file -`, { credential: SECRET }],
    [`${HUB} --token-env MINE`, { credential: SECRET }],
    [`${PASSWORD} --password-file -`, { username: "bob", password: SECRET }],
    [`invite accept --code-env MINE`, { code: SECRET }],
    [`${BUILDS} --secret-arg MINE`, { args: { MINE: { value: SECRET, secret: true } } }],
    [`${BUILDS} --secret-arg A=@-`, { args: { A: { value: SECRET, secret: true } } }],
    [
      `${VARIABLE} --secret --value-file -`,
      { edits: [{ op: "set", key: "KEY", kind: "secret", value: SECRET, revision: null }] },
    ],
    [
      `unit exec ${UNIT} --env MINE -- env`,
      { cmd: ["env"], env: [{ key: "MINE", value: SECRET }] },
    ],
  ] as const)("%s reads one and prints none", ([line, body]) =>
    Effect.gen(function* () {
      const ran = yield* alloco(line.split(" "), taking(), {
        stdin: `${SECRET}\n`,
        env: { MINE: SECRET },
      });
      const sent = ran.sent.at(-1)?.body;
      assert.deepInclude(sent, body);
      assert.notInclude([...ran.out, ...ran.err].join("\n"), SECRET);
    }),
  );

  it.effect.each([
    `${HUB} ${SECRET}`,
    `${HUB} --token ${SECRET}`,
    `${HUB} --token-file ${SECRET}`,
    `${HUB} --token-env ${SECRET}`,
    `${HUB} -${SECRET}`,
    `${SECRET}`,
    `system ${SECRET}`,
    `${VARIABLE} ${SECRET} --secret`,
    `${VARIABLE}=${SECRET}`,
    `variable set --unit ${UNIT} --dotenv ${SECRET}`,
    `${BUILDS} --secret-arg A=${SECRET}`,
    `unit exec ${UNIT} --env ${SECRET} -- env`,
    `auth login --token-file ${SECRET}`,
    `check ${SECRET}`,
    `backup get ${SECRET}`,
  ])("%s is refused without repeating it", (line) =>
    Effect.gen(function* () {
      const ran = yield* alloco(line.split(" "), taking());
      assert.strictEqual(ran.code, EXIT.invalid, line);
      assert.notInclude([...ran.out, ...ran.err].join("\n"), SECRET);
      assert.isTrue(ran.sent.every(({ method }) => method === "GET"));
    }),
  );

  it.effect("asks for a missing one by its flags, and for one source only", () =>
    Effect.gen(function* () {
      const none = yield* alloco(["invite", "accept"], taking());
      assert.include(none.err[0], "--code-file (- for stdin) or --code-env");
      const both = yield* alloco(
        [...HUB.split(" "), "--token-file", "-", "--token-env", "MINE"],
        taking(),
      );
      assert.strictEqual(both.code, EXIT.invalid);
      const empty = yield* alloco([...HUB.split(" "), "--token-file", "-"], taking());
      assert.strictEqual(empty.code, EXIT.invalid, "an empty file");
    }),
  );
});
