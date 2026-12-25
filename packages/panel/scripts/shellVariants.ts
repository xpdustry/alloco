import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const SRC = NodePath.join(import.meta.dirname, "..", "src");

/** Width-keyed classes kept as density: `"*"` keeps a whole file's, a list keeps those classes. */
const KEEP: Readonly<Record<string, "*" | ReadonlyArray<string>>> = {
  "account/AgentTokenDialog.ts": "*",
};

/** A class token starts after whitespace, a quote or a backtick, as in `"px-4 md:px-6"` or `@apply`. */
const TOKEN = /(^|[\s"'`])(max-md|md):([^\s"'`]+)/gmu;

const files = (dir: string): Array<string> =>
  NodeFS.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return /\.(?:ts|css)$/u.test(entry.name) && !entry.name.endsWith(".test.ts") ? [path] : [];
  });

const classes = (file: string, source: string) => {
  const keep = KEEP[file];
  if (keep === "*") return source;
  return source.replace(TOKEN, (whole, before: string, breakpoint: string, rest: string) => {
    if (keep?.includes(`${breakpoint}:${rest}`) === true) return whole;
    return `${before}${breakpoint === "md" ? "desk" : "phone"}:${rest}`;
  });
};

let changed = 0;
for (const path of files(SRC)) {
  const file = NodePath.relative(SRC, path);
  const source = NodeFS.readFileSync(path, "utf8");
  const next = classes(file, source);
  if (next === source) continue;
  NodeFS.writeFileSync(path, next);
  changed += 1;
}
console.log(`Moved ${changed} files to the shell.`);
