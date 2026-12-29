import * as NodeFS from "node:fs";

import { RecipeFormat, RecipeLimits } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";
import * as Struct from "effect/Struct";

import { limitsOfRecipe, specOfRecipe } from "#units/UnitSpecs.ts";

import * as Parser from "./Parser.ts";

const RECIPES = new URL("../../../../../recipes/", import.meta.url);
const SHIPPED = new URL("./shipped/", import.meta.url);

const BASE = `slug: a
name: A
runtime: { image: x, user: { uid: 1000, gid: 1000 }, console: true }
volumes: [{ name: srv, target: /srv }]
`;

/** `sha256` of the canonical JSON of `{ recipe, spec, limits }`, as v2026.12.6 parsed each. */
const BEFORE = {
  "mindustry-9a73b643.yaml": "3098da55173e1a327a2d3f12efe84fb946affd831d692dc02c0c832e73f35d4c",
  "mindustry-dff92c78.yaml": "0a25f058960804dbb1a415e75c6663f425e67ad6ff0f9eb70990237a1c7d5534",
  "paper-3b665f16.yaml": "1e2ede5f7c7b1fb469f8d7c087c54c65de0ce1e4d363bc6bc8998beb0ac0d24f",
  "paper-595116f4.yaml": "38449e2c1726a76a8e23b8abfda0525a459f328c7f1fc82416e62204d05d285e",
  "paper-850bfb6f.yaml": "8a409d5119b3849225898cca9745a2679fba74fef74993c1a080e2b60b923b1c",
  "paper-8f3300ae.yaml": "2ef700f50181db562afed3ae8b640f35eeb6b13a165baf3ee95d1c2cf9accfdb",
};

const parsed = (yaml: string) =>
  Result.getOrThrowWith(Parser.parse(yaml), ({ message }) => new Error(message));

const problemsOf = (yaml: string) =>
  Result.match(Parser.parseNew(yaml), {
    onFailure: ({ issues }) => issues.map(RecipeFormat.issueText),
    onSuccess: () => [],
  });

describe("recipes/format/Parser", () => {
  it.each(Object.entries(BEFORE))("parses shipped %s to the game it always made", (file, hash) => {
    const read = parsed(NodeFS.readFileSync(new URL(file, SHIPPED), "utf8"));
    const { kind, ports, lifecycle, ...rest } = read;
    // What the format added reads as what it meant before: a game, its ports not HTTP.
    assert.strictEqual(kind, "game");
    assert.isTrue(ports.every((port) => !port.http));
    const recipe = {
      ...rest,
      ports: ports.map((port) => Struct.omit(port, ["http"])),
      // Dropped from the format since: nothing read it.
      lifecycle: { ...lifecycle, backup: "stop" },
    };
    const behaviour = { recipe, spec: specOfRecipe(read), limits: limitsOfRecipe(read) };
    assert.strictEqual(Crypto.sha256Hex(canonicalJson(behaviour)), hash);
  });

  it.each(NodeFS.readdirSync(RECIPES).filter((file) => file.endsWith(".yaml")))(
    "takes recipes/%s, named for its slug",
    (file) => {
      const yaml = NodeFS.readFileSync(new URL(file, RECIPES), "utf8");
      assert.deepStrictEqual(problemsOf(yaml), []);
      assert.strictEqual(`${parsed(yaml).slug}.yaml`, file);
    },
  );

  it("still reads a saved revision that a new recipe could not be", () => {
    const aliased = `${BASE}lifecycle: { backup: pause }\ndescription: &text b\nversion: *text\n`;
    assert.strictEqual(parsed(aliased).version, "b");
    assert.lengthOf(problemsOf(aliased), 1);
  });

  it.each([
    ["slug: [\n", /^yaml: /u],
    ["slug: a\nslug: b\n", /^yaml: Map keys must be unique/u],
    [`# ${"x".repeat(RecipeLimits.MAX_BYTES)}`, /^larger than/u],
    [`ports: [${"{},".repeat(RecipeLimits.MAX_TOKENS)}]`, /YAML tokens/u],
    [`${BASE}description: &text b\nversion: *text\n`, /aliases/u],
    [`${BASE}managedFiles: [{ target: /srv/a, content: "{{not valid}}" }]`, /only \{\{NAME\}\}/u],
  ])("refuses a new recipe that is unreadable or slow to check, case %#", (yaml, problem) => {
    assert.match(problemsOf(yaml).join("\n"), problem);
  });

  // What the schema refuses is said first, and alone.
  it.each([
    [
      "wipe: [{ volume: srv, path: ../etc }, { volume: srv, path: /etc }, { volume: srv, path: . }]",
      [0, 1, 2].map(
        (index) =>
          `wipe[${index}].path: must be a relative path inside the volume, without \`.\` or \`..\``,
      ),
    ],
    [
      `wipe: [{ volume: other, path: world }]
install:
  - shell: { script: apt-get install curl }
  - shell: { script: chown -R 1000 . }
  - shell: { script: echo my-chowner }
  - steamcmd: { appId: 1, installDir: /elsewhere, login: { username: USER, password: PASS } }
  - github_release: { repo: a/b, assetPattern: x, dest: /srv }
variables: { R: { required: true, default: x } }
`,
      [
        "wipe[0].volume: other is not a declared volume",
        "install[0].shell.script: apt-get is not supported. Use the installer image's tools. Runtime filesystems are read-only.",
        "install[1].shell.script: chown is not supported. alloco sets volume ownership before installation.",
        "install[3].steamcmd.installDir: must be inside a declared volume",
        "install[3].steamcmd.login.username: does not match a declared variable",
        "install[3].steamcmd.login.password: must name a secret variable",
        "install[4].github_release.dest: a downloaded file cannot replace a volume",
        "variables.R.default: a required variable cannot have a default",
      ],
    ],
    [
      `variables:
  A: { type: string, min: 1 }
  B: { type: integer, min: 5, max: 4 }
  C: { type: boolean, options: ["true"] }
  D: { type: choice }
  E: { type: choice, options: [a, a, ""] }
  G: { type: boolean, secret: true }
  H: { type: boolean, default: "yes" }
  I: { type: integer, max: 3, default: "4" }
  N: { type: integer, default: "" }
`,
      [
        "variables.A.min: min and max are for integer variables, not string",
        "variables.B.min: min 5 is above max 4",
        "variables.C.options: options are for choice variables, not boolean",
        "variables.D.type: a choice variable lists its options",
        "variables.E.options: an option cannot be empty",
        "variables.E.options: option a is listed twice",
        "variables.G.secret: only string variables can be secret",
        "variables.H.default: default must be true or false",
        "variables.I.default: default must be at most 3",
        "variables.N.default: default cannot be empty for a typed variable; leave it out instead",
      ],
    ],
  ])("refuses what cannot work, each problem at its path, case %#", (yaml, problems) => {
    assert.deepStrictEqual(problemsOf(BASE + yaml), problems);
  });
});
