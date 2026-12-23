/**
 * Fails when the built panel outgrows its budget: the entry every page loads, the largest chunk a
 * route loads after it, all the scripts together, and the stylesheets. Run after a build:
 * `pnpm check:bundle`.
 *
 * Each budget is its size when set plus about 5%. Raise one on purpose, in the change that needs
 * the room, and say why there.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const KB = 1000;

const BUDGETS = {
  // 668 kB on 2026-12-22.
  entry: 700 * KB,
  // ServerPage, 518 kB on 2026-12-22.
  route: 545 * KB,
  // Every script: a second chunk nearly as large, or the entry split in two, shows here.
  // 4,660 kB on 2026-12-22.
  js: 4890 * KB,
  // 327 kB on 2026-12-22.
  css: 343 * KB,
};

const DIST = NodePath.join(import.meta.dirname, "..", "dist");
const ASSETS = NodePath.join(DIST, "assets");

const html = NodeFS.readFileSync(NodePath.join(DIST, "index.html"), "utf8");
const entry = /<script type="module"[^>]* src="\/assets\/([^"]+\.js)"/u.exec(html)?.[1];
if (entry === undefined) throw new Error("No entry script in dist/index.html");

const files = NodeFS.readdirSync(ASSETS).map((name) => ({
  name,
  size: NodeFS.statSync(NodePath.join(ASSETS, name)).size,
}));
const chunks = files.filter((file) => file.name.endsWith(".js") && file.name !== entry);
const largest = chunks.reduce((a, b) => (b.size > a.size ? b : a));
const css = files.filter((file) => file.name.endsWith(".css"));

const measured = [
  {
    what: `entry (${entry})`,
    size: files.find((file) => file.name === entry)?.size ?? 0,
    budget: BUDGETS.entry,
  },
  { what: `largest chunk (${largest.name})`, size: largest.size, budget: BUDGETS.route },
  {
    what: "all scripts",
    size: files
      .filter((file) => file.name.endsWith(".js"))
      .reduce((total, file) => total + file.size, 0),
    budget: BUDGETS.js,
  },
  {
    what: "stylesheets",
    size: css.reduce((total, file) => total + file.size, 0),
    budget: BUDGETS.css,
  },
];

const kb = (bytes: number) => `${(bytes / KB).toFixed(1)} kB`;
let over = false;
for (const { what, size, budget } of measured) {
  const fits = size <= budget;
  over ||= !fits;
  console.log(`${fits ? "ok  " : "OVER"} ${what}: ${kb(size)} of ${kb(budget)}`);
}
if (over) {
  console.error(
    "The panel outgrew its bundle budget: trim it, or raise the budget in this file and say why.",
  );
  process.exit(1);
}
