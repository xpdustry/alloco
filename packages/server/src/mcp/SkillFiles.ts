/**
 * Reads shipped Agent Skills from `.agents/skills/` at the repository root.
 * `Bundle.ts`, `BuildCli.ts` and `flake.nix` replace this module at build time with its contents
 * inlined, so the Docker image and standalone CLI need no `.agents/` directory at runtime.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- dev/test loader replaced with static literals at bundle time.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- dev/test loader replaced with static literals at bundle time.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export interface ShippedSkill {
  readonly name: string;
  readonly files: Readonly<Record<string, string>>;
}

const SKILLS_DIR = NodeURL.fileURLToPath(new URL("../../../../.agents/skills", import.meta.url));

const byName = (a: NodeFS.Dirent, b: NodeFS.Dirent) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

const readTree = (root: string, prefix = ""): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const entry of NodeFS.readdirSync(root, { withFileTypes: true }).sort(byName)) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const abs = NodePath.join(root, entry.name);
    if (entry.isDirectory()) {
      Object.assign(out, readTree(abs, rel));
    } else if (entry.isFile()) {
      out[rel] = NodeFS.readFileSync(abs, "utf8");
    }
  }
  return out;
};

export const SHIPPED_SKILLS: ReadonlyArray<ShippedSkill> = NodeFS.readdirSync(SKILLS_DIR, {
  withFileTypes: true,
})
  .filter((entry) => entry.isDirectory())
  .sort(byName)
  .map((entry) => ({
    name: entry.name,
    files: readTree(NodePath.join(SKILLS_DIR, entry.name)),
  }));
