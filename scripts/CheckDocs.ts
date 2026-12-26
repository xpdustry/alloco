/**
 * Fails on any Markdown document that is not on the list. Facts for users go in README.md, and facts
 * for agents in an AGENTS.md or beside the code.
 */
import * as NodeProcess from "node:process";

const ALLOWED = [
  /^README\.md$/u,
  /^LICENSE\.md$/u,
  /^(?:packages\/[\w-]+\/)?AGENTS\.md$/u,
  /^\.agents\/skills\/[\w-]+\/SKILL\.md$/u,
  /^marketing\/README\.md$/u,
  /^(?:marketing|packages\/panel)\/THIRD_PARTY\.md$/u,
];

const { stdout, success } = Bun.spawnSync(
  ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "*.md", "*.mdx"],
  { stderr: "inherit" },
);
if (!success) NodeProcess.exit(1);

const files = stdout.toString().split("\0").filter(Boolean);
const strays = files.filter(
  (file) => Bun.file(file).size > 0 && !ALLOWED.some((allowed) => allowed.test(file)),
);
if (strays.length > 0) {
  NodeProcess.stderr.write(
    `${strays.join("\n")}\n\nDo not add Markdown documents. Put what users need in README.md, and what agents need in AGENTS.md.\n`,
  );
  NodeProcess.exit(1);
}
