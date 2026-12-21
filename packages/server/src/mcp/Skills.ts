/** Agent Skills served over MCP (SEP-2640, `io.modelcontextprotocol/skills`), bundled from `.agents/skills/`. */
import { McpServer, Skill } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { SHIPPED_SKILLS } from "./SkillFiles.ts";

export const DEPLOY_GITHUB_ACTION_URI = "skill://deploy-from-github-actions/SKILL.md";

export const uriOf = (name: string) => `skill://${name}/SKILL.md`;

export const layer = Layer.effectDiscard(
  Effect.forEach(
    SHIPPED_SKILLS,
    (entry) =>
      Effect.flatMap(Skill.fromFiles(entry.files), (skill) =>
        McpServer.registerSkill(skill, { uri: uriOf(entry.name) }),
      ),
    { concurrency: 1 },
  ),
);
