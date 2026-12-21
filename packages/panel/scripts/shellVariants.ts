/**
 * Moves the panel from width breakpoints to the shell (`<html data-shell>`, picked by public/boot.js).
 * Run from the repository root, then format: `node packages/panel/scripts/shellVariants.ts && pnpm format`.
 * It is idempotent, so it can run again after a rebase brings in new classes.
 *
 * - `useIsMobile()` becomes `useShell() === "phone"`, imported from navigation/shell.ts.
 * - `md:` becomes `desk:` and `max-md:` becomes `phone:`: in this panel they nearly all switch
 *   between the phone's chrome and the desktop's (edge-to-edge cards, gutters, the dock's clearance,
 *   what each chrome shows or hides, the phone's larger text). A phone on its side now gets the
 *   phone's chrome, so its content follows. iPads, desktops and upright phones resolve as before.
 * - Content density stays on the width. KEEP lists the layouts inside dialogs and cards that only
 *   ask for room: a landscape phone has that room, whichever chrome it wears.
 * - `sm:`, `lg:`, `xl:` and container queries are density already and stay as they are.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const SRC = NodePath.join(import.meta.dirname, "..", "src");

/** Width-keyed classes kept as density: `"*"` keeps a whole file's, a list keeps those classes. */
const KEEP: Readonly<Record<string, "*" | ReadonlyArray<string>>> = {
  // A token's two columns and its scope picker need room, not desktop chrome.
  "auth/TokenDialog.tsx": "*",
  // A variable's key beside its value in the picker's rows.
  "variables/VariablePicker.tsx": "*",
  // Settings fields in two columns where they fit.
  "node/NodeSettingsCard.tsx": ["md:grid-cols-2"],
};

/** A class token starts after whitespace, a quote or a backtick, as in `"px-4 md:px-6"` or `@apply`. */
const TOKEN = /(^|[\s"'`])(max-md|md):([^\s"'`]+)/gmu;

const files = (dir: string): Array<string> =>
  NodeFS.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return /\.(?:tsx?|css)$/u.test(entry.name) && !/\.test\.tsx?$/u.test(entry.name) ? [path] : [];
  });

const classes = (file: string, source: string) => {
  const keep = KEEP[file];
  if (keep === "*") return source;
  return source.replace(TOKEN, (whole, before: string, breakpoint: string, rest: string) => {
    if (keep?.includes(`${breakpoint}:${rest}`) === true) return whole;
    return `${before}${breakpoint === "md" ? "desk" : "phone"}:${rest}`;
  });
};

const SIDEBAR_IMPORT = /import \{([^}]*)\} from "(\.{1,2}\/[^"]*?)shadcn\/sidebar\.tsx";\n/u;

const hooks = (file: string, source: string) => {
  if (!source.includes("useIsMobile")) return source;
  let next = source.replaceAll("useIsMobile()", 'useShell() === "phone"');
  const shell = NodePath.relative(
    NodePath.dirname(NodePath.join(SRC, file)),
    NodePath.join(SRC, "navigation", "shell.ts"),
  );
  const specifier = shell.startsWith(".") ? shell : `./${shell}`;
  next = next.replace(SIDEBAR_IMPORT, (_whole, names: string, prefix: string) => {
    const rest = names
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== "" && name !== "useIsMobile");
    const sidebar =
      rest.length === 0
        ? ""
        : `import { ${rest.join(", ")} } from "${prefix}shadcn/sidebar.tsx";\n`;
    return `${sidebar}import { useShell } from "${specifier}";\n`;
  });
  return next;
};

let changed = 0;
for (const path of files(SRC)) {
  const file = NodePath.relative(SRC, path);
  const source = NodeFS.readFileSync(path, "utf8");
  const moved = classes(file, source);
  // The sidebar defines the old hook; it is retired by hand.
  const next = file === "ui/shadcn/sidebar.tsx" ? moved : hooks(file, moved);
  if (next === source) continue;
  NodeFS.writeFileSync(path, next);
  changed += 1;
}
console.log(`Moved ${changed} files to the shell.`);
