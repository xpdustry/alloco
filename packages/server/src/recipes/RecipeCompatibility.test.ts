/**
 * Every Paper and Mindustry YAML alloco has shipped still parses to what it did at v2026.12.6:
 * the same recipe, process spec and limits. The hashes were taken with that release's parser.
 */
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";
import * as Struct from "effect/Struct";

import { limitsOfRecipe, specOfRecipe } from "#units/UnitSpecs.ts";

import * as Parser from "./format/Parser.ts";

const SHIPPED = NodeURL.fileURLToPath(new URL("./format/shipped", import.meta.url));

/** `sha256` of the canonical JSON of `{ recipe, spec, limits }`, as v2026.12.6 parsed each. */
const BEFORE: Readonly<Record<string, string>> = {
  "mindustry-9a73b643.yaml": "3098da55173e1a327a2d3f12efe84fb946affd831d692dc02c0c832e73f35d4c",
  "mindustry-dff92c78.yaml": "0a25f058960804dbb1a415e75c6663f425e67ad6ff0f9eb70990237a1c7d5534",
  "paper-3b665f16.yaml": "1e2ede5f7c7b1fb469f8d7c087c54c65de0ce1e4d363bc6bc8998beb0ac0d24f",
  "paper-595116f4.yaml": "38449e2c1726a76a8e23b8abfda0525a459f328c7f1fc82416e62204d05d285e",
  "paper-850bfb6f.yaml": "8a409d5119b3849225898cca9745a2679fba74fef74993c1a080e2b60b923b1c",
  "paper-8f3300ae.yaml": "2ef700f50181db562afed3ae8b640f35eeb6b13a165baf3ee95d1c2cf9accfdb",
};

describe("recipes/RecipeCompatibility", () => {
  it.each(Object.keys(BEFORE))("parses shipped %s to the game it always made", (file) => {
    const parsed = Parser.parse(NodeFS.readFileSync(`${SHIPPED}/${file}`, "utf8"));
    if (Result.isFailure(parsed)) return assert.fail(parsed.failure.message);
    const { kind, ports, lifecycle, ...rest } = parsed.success.recipe;
    // What the format added reads as what it meant before: a game, its ports not HTTP.
    assert.strictEqual(kind, "game");
    assert.isTrue(ports.every((port) => !port.http));
    const recipe = {
      ...rest,
      ports: ports.map((port) => Struct.omit(port, ["http"])),
      // Dropped from the format since: nothing read it.
      lifecycle: { ...lifecycle, backup: "stop" },
    };
    const behaviour = {
      recipe,
      spec: specOfRecipe(parsed.success.recipe),
      limits: limitsOfRecipe(parsed.success.recipe),
    };
    assert.strictEqual(Crypto.sha256Hex(canonicalJson(behaviour)), BEFORE[file]);
  });
});
