import * as NodeFS from "node:fs";

import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import * as Parser from "#recipe-format/Parser.ts";

const RECIPES = new URL("../../../../recipes/", import.meta.url);

const bundled = NodeFS.readdirSync(RECIPES)
  .filter((file) => file.endsWith(".yaml"))
  .toSorted();

describe("bundled recipes", () => {
  it("ships some", () => {
    assert.includeMembers(bundled, ["mindustry.yaml", "paper.yaml"]);
  });

  it.each(bundled)("%s parses, named for its slug", (file) => {
    const result = Parser.parse(NodeFS.readFileSync(new URL(file, RECIPES), "utf8"));
    if (Result.isFailure(result)) assert.fail(result.failure.issues.join("\n"));
    assert.strictEqual(`${result.success.recipe.slug}.yaml`, file);
  });

  it("asks Paper's EULA as a required boolean its install checks", () => {
    const result = Parser.parse(NodeFS.readFileSync(new URL("paper.yaml", RECIPES), "utf8"));
    if (Result.isFailure(result)) return assert.fail(result.failure.issues.join("\n"));
    const { recipe } = result.success;
    assert.deepStrictEqual(recipe.variables["ACCEPT_EULA"], {
      description: "Accept the Minecraft EULA (https://aka.ms/MinecraftEULA).",
      type: "boolean",
      required: true,
      secret: false,
    });
    const guard = recipe.install[0];
    assert.include(
      guard !== undefined && "shell" in guard ? guard.shell.script : "",
      '"$ACCEPT_EULA" != true',
    );
  });
});
