import { assert, describe, it } from "@effect/vitest";
import { McpProtocol, McpTest, Skill } from "effect/ai";
import * as Effect from "effect/Effect";

import { SHIPPED_SKILLS } from "./SkillFiles.ts";
import * as Skills from "./SkillResources.ts";

describe("mcp/Skills", () => {
  it.effect("parses every skill under .agents/skills and names only current permissions", () =>
    Effect.gen(function* () {
      const LEVEL =
        /\b(?:console|power|data|config|configuration|network|access|node)[ :-](?:read|write|full|none)\b/iu;
      assert.isAtLeast(SHIPPED_SKILLS.length, 1);
      for (const entry of SHIPPED_SKILLS) {
        const skill = yield* Skill.fromFiles(entry.files);
        assert.strictEqual(skill.frontmatter.name, entry.name);
        assert.isFalse(LEVEL.test(skill.instructions), entry.name);
      }
      const deploy = SHIPPED_SKILLS.find((entry) => entry.name === "deploy-from-github-actions");
      assert.isDefined(deploy);
      if (deploy === undefined) return;
      const parsed = yield* Skill.fromFiles(deploy.files);
      for (const permission of [
        "power.update",
        "power.control",
        "settings.write",
        "settings.read",
        "servers.custom",
      ]) {
        assert.include(parsed.instructions, permission);
      }
      assert.include(parsed.instructions, "vars.ALLOCO_UNIT");
    }),
  );

  it.effect.each([McpProtocol.v2026_07_28, McpProtocol.v2025_11_25])(
    "serves the shipped skills as resources on $protocolVersion",
    (protocol) =>
      Effect.gen(function* () {
        const client = yield* McpTest.makeClient(Skills.layer, {
          protocols: [protocol],
        });
        const listed = yield* client.listResources();
        assert.deepStrictEqual(
          listed.resources.map((resource) => resource.uri),
          SHIPPED_SKILLS.map((entry) => Skills.uriOf(entry.name)),
        );
        const read = yield* client.readResource({ uri: Skills.DEPLOY_GITHUB_ACTION_URI });
        assert.strictEqual(read.contents.length, 1);
        const [first] = read.contents;
        assert.isDefined(first);
        if (first === undefined || !("text" in first)) return;
        const parsed = yield* Skill.fromFiles({ "SKILL.md": first.text });
        assert.strictEqual(parsed.frontmatter.name, "deploy-from-github-actions");
        assert.include(parsed.instructions, "xpdustry/alloco");
      }).pipe(Effect.scoped),
  );
});
