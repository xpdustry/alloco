import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

const KB = 1000;

const BUDGETS = {
  /** The entry and every script it imports statically: what a first visit loads before it runs. */
  entry: 700 * KB,
  /** The largest script that loads later. */
  route: 375 * KB,
  /** Every script: a second chunk nearly as large shows here. */
  js: 3920 * KB,
  css: 301 * KB,
};

const DIST = NodePath.join(import.meta.dirname, "..", "dist");
const ASSETS = NodePath.join(DIST, "assets");

const html = NodeFS.readFileSync(NodePath.join(DIST, "index.html"), "utf8");
const entry = /<script type="module"[^>]* src="\/assets\/([^"]+\.js)"/u.exec(html)?.[1];
if (entry === undefined) throw new Error("No entry script in dist/index.html");

const read = (name: string) => NodeFS.readFileSync(NodePath.join(ASSETS, name));
const transpiler = new Bun.Transpiler({ loader: "js" });

/** `name` and every script that must load before it runs. */
const closureOf = (name: string, seen = new Set<string>()): ReadonlySet<string> => {
  if (seen.has(name)) return seen;
  seen.add(name);
  for (const { kind, path } of transpiler.scanImports(read(name)))
    if (kind === "import-statement") closureOf(NodePath.basename(path), seen);
  return seen;
};

const names = NodeFS.readdirSync(ASSETS);
const scripts = names.filter((name) => name.endsWith(".js"));
const first = closureOf(entry);
const later = scripts.filter((name) => !first.has(name));
const sizeOf = (name: string) => NodeFS.statSync(NodePath.join(ASSETS, name)).size;
const largest = later.reduce((a, b) => (sizeOf(b) > sizeOf(a) ? b : a));

const measured = [
  {
    what: `entry (${entry} and ${first.size - 1} scripts it imports)`,
    files: [...first],
    budget: BUDGETS.entry,
  },
  { what: `largest later script (${largest})`, files: [largest], budget: BUDGETS.route },
  { what: "all scripts", files: scripts, budget: BUDGETS.js },
  {
    what: "stylesheets",
    files: names.filter((name) => name.endsWith(".css")),
    budget: BUDGETS.css,
  },
];

const kb = (bytes: number) => `${(bytes / KB).toFixed(1)} kB`;
let over = false;
for (const { what, files, budget } of measured) {
  const size = files.reduce((total, name) => total + sizeOf(name), 0);
  const zipped = files.reduce((total, name) => total + NodeZlib.gzipSync(read(name)).length, 0);
  const fits = size <= budget;
  over ||= !fits;
  console.log(
    `${fits ? "ok  " : "OVER"} ${what}: ${kb(size)} of ${kb(budget)}, ${kb(zipped)} gzip`,
  );
}
if (over) {
  console.error(
    "The panel outgrew its bundle budget: trim it, or raise the budget in this file and say why.",
  );
  process.exit(1);
}
