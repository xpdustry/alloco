import { Catalog } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import grafana from "../recipes/marks/grafana.svg";
import loki from "../recipes/marks/loki.svg";
import mindustry from "../recipes/marks/mindustry.webp";
import palworld from "../recipes/marks/palworld.webp";
import paper from "../recipes/marks/papermc.svg";
import postgresql from "../recipes/marks/postgresql.svg";
import rustfs from "../recipes/marks/rustfs.svg";
import satisfactory from "../recipes/marks/satisfactory.webp";
import terraria from "../recipes/marks/terraria.webp";
import velocity from "../recipes/marks/velocity.svg";
import { type RecipeCategory, recipeCategory, recipeTerms } from "../recipes/recipeCatalogView.ts";
import { cn } from "./cn.ts";
import { Icon, type IconName } from "./Icons.ts";
import { BrandMark, type RecipeBrand } from "./recipeBrands.ts";

const FITS = {
  tile: "size-full rounded-[inherit] object-contain outline-1 -outline-offset-1 outline-white/8",
  tall: "size-[86%] object-contain",
  wide: "size-[82%] object-contain",
  round: "size-[76%] object-contain",
} as const;

const PICTURES: Readonly<Record<string, readonly [src: string, fit: keyof typeof FITS]>> = {
  grafana: [grafana, "round"],
  loki: [loki, "round"],
  mindustry: [mindustry, "tile"],
  palworld: [palworld, "tile"],
  paper: [paper, "round"],
  postgresql: [postgresql, "round"],
  rustfs: [rustfs, "round"],
  satisfactory: [satisfactory, "tile"],
  terraria: [terraria, "tall"],
  velocity: [velocity, "wide"],
};

const TONES = {
  game: "bg-tone-game/12 text-tone-game ring-tone-game/25",
  web: "bg-tone-web/12 text-tone-web ring-tone-web/25",
  database: "bg-tone-database/12 text-tone-database ring-tone-database/25",
  service: "bg-tone-service/12 text-tone-service ring-tone-service/25",
} as const;

/** MariaDB and Valkey ask that their colours are kept, which need a light tile. */
const MARKS: Readonly<Record<string, readonly [brand: RecipeBrand, tile: string]>> = {
  caddy: ["caddy", "bg-white"],
  mariadb: ["mariadb", "bg-white"],
  "uptime-kuma": ["uptime-kuma", "bg-muted"],
  valkey: ["valkey", "bg-white"],
};

type Glyph = readonly [icon: IconName, tone: keyof typeof TONES];

const GLYPHS: Readonly<Record<string, Glyph>> = {
  database: ["database", "database"],
  gamepad: ["gamepad", "game"],
  blocks: ["blocks", "game"],
  swords: ["swords", "game"],
  globe: ["globe", "web"],
  key: ["key", "service"],
  chart: ["chart", "service"],
  network: ["network", "service"],
  bot: ["bot", "service"],
  chat: ["chat", "service"],
  music: ["music", "service"],
  storage: ["storage", "service"],
  package: ["package", "service"],
  terminal: ["terminal", "service"],
};

/** Silhouettes for a kind, with room around their details at 16 pixels. */
const KINDS = {
  game: "M5.2 3.5h5.6c2 0 2.85 1.3 3.23 3.22l.8 4.12c.33 1.82-1.6 2.73-2.85 1.4l-1.73-1.82h-4.5l-1.73 1.82C2.77 13.57.84 12.66 1.17 10.84l.8-4.12C2.35 4.8 3.2 3.5 5.2 3.5ZM4.6 5h1.45v1.35H7.4V7.8H6.05v1.35H4.6V7.8H3.25V6.35H4.6ZM9.7 7.1a1.27 1.27 0 1 0 2.54 0 1.27 1.27 0 1 0-2.54 0",
  service:
    "M8 1 13.9 4.2 8 7.35 2.1 4.2ZM1.5 5.4l5.8 3.1v6.4l-5.8-3.2ZM14.5 5.4l-5.8 3.1v6.4l5.8-3.2Z",
  database: "M2 4a6 2.65 0 1 0 12 0A6 2.65 0 1 0 2 4M2 6.45Q8 9.7 14 6.45V12a6 2.65 0 0 1-12 0Z",
} as const;

const KindGlyph = <M>(h: Html.H<M>, kind: keyof typeof KINDS) =>
  h.svg
    .class("size-1/2")
    .attrs({ viewBox: "0 0 16 16", fill: "currentColor", "aria-hidden": "true" })
    .children(h.path.attrs({ "fill-rule": "evenodd", d: KINDS[kind] }));

const DATABASE = /postgres|mysql|mariadb|redis|valkey|mongo|clickhouse|sqlite/u;
const WEB = /nginx|caddy|httpd|apache|node|next|nuxt|php|web|static/u;

const glyphOf = (unit: Catalog.Unit | Catalog.FleetUnit): Glyph => {
  if (unit.kind === "game") return ["gamepad", "game"];
  const image = "config" in unit ? (unit.config?.process?.image.toLowerCase() ?? "") : "";
  if (DATABASE.test(image)) return ["database", "database"];
  return WEB.test(image) ? ["globe", "web"] : ["server", "service"];
};

const IconTile = <M>(
  h: Html.H<M>,
  options: {
    readonly icon: string | null;
    readonly glyph: IconName;
    readonly tone: keyof typeof TONES;
    readonly kind?: keyof typeof KINDS;
    readonly className: string;
  },
) => {
  const picture = options.icon === null ? undefined : PICTURES[options.icon];
  const mark = options.icon === null ? undefined : MARKS[options.icon];
  return h.span
    .class(
      cn(
        "inline-flex shrink-0 items-center justify-center",
        options.className,
        mark !== undefined
          ? cn(mark[1], "ring-border")
          : picture === undefined
            ? TONES[options.tone]
            : "bg-muted ring-border",
      ),
    )
    .attrs({ "aria-hidden": "true", "data-recipe-icon": options.icon ?? undefined })
    .children(
      mark !== undefined
        ? BrandMark(h, mark[0], "size-3/5")
        : picture === undefined
          ? options.kind === undefined
            ? Icon(h, options.glyph, "size-1/2")
            : KindGlyph(h, options.kind)
          : h.img.class(FITS[picture[1]]).attrs({ src: picture[0], alt: "" }),
    );
};

export const iconOf = (recipe: Catalog.Recipe) => Catalog.recipeIcon(recipe.latestRevision.yaml);

/** The icon of the recipe a server runs, among the recipes read so far. */
export const iconsOf = (recipes: ReadonlyArray<Catalog.Recipe> = []) => {
  const icons = new Map(recipes.map((recipe) => [recipe.id, iconOf(recipe)] as const));
  return ({ recipeId }: Pick<Catalog.Unit, "recipeId">) =>
    recipeId === null ? null : (icons.get(recipeId) ?? null);
};

export const UnitTile = <M>(
  h: Html.H<M>,
  unit: Catalog.Unit | Catalog.FleetUnit,
  icon: string | null,
  className = "size-8",
) => {
  const [glyph, tone] = (icon === null ? undefined : GLYPHS[icon]) ?? glyphOf(unit);
  const known = icon !== null && (icon in PICTURES || icon in MARKS || icon in GLYPHS);
  return IconTile(h, {
    icon,
    glyph,
    tone,
    ...(known || tone === "web" ? {} : { kind: tone }),
    className: cn("rounded-md ring-1 ring-inset", className),
  });
};

const CATEGORIES: Readonly<Record<RecipeCategory, Glyph>> = {
  game: ["gamepad", "game"],
  web: ["globe", "web"],
  database: ["database", "database"],
  auth: ["shield", "service"],
  tooling: ["layers", "service"],
};

const GAMES: ReadonlyArray<readonly [word: string, icon: IconName]> = [
  ["claj", "network"],
  ["forge", "anvil"],
  ["paper", "box"],
  ["minecraft", "box"],
  ["mindustry", "hexagon"],
  ["palworld", "paw"],
  ["satisfactory", "factory"],
  ["terraria", "trees"],
  ["velocity", "network"],
];

const suggestedGlyph = (recipe: { readonly slug: string; readonly name: string }): Glyph => {
  const category = recipeCategory(recipe);
  const terms = recipeTerms(recipe);
  const game = category === "game" ? GAMES.find(([word]) => terms.has(word)) : undefined;
  return game === undefined ? CATEGORIES[category] : [game[1], "game"];
};

export const RecipeTile = <M>(
  h: Html.H<M>,
  recipe: { readonly slug: string; readonly name: string },
  icon: string | null,
  className = "size-9",
) => {
  const [glyph, tone] = (icon === null ? undefined : GLYPHS[icon]) ?? suggestedGlyph(recipe);
  return IconTile(h, { icon, glyph, tone, className: cn("rounded-lg", className) });
};

export const RECIPE_GLYPHS = [
  ["gamepad", "Gamepad"],
  ["blocks", "Blocks"],
  ["swords", "Swords"],
  ["globe", "Globe"],
  ["database", "Database"],
  ["key", "Key"],
  ["chart", "Chart"],
  ["network", "Network"],
  ["bot", "Bot"],
  ["chat", "Chat"],
  ["music", "Music"],
  ["storage", "Storage"],
  ["package", "Package"],
  ["terminal", "Terminal"],
] as const;

export const RECIPE_MARKS = [
  ["caddy", "Caddy"],
  ["grafana", "Grafana"],
  ["loki", "Loki"],
  ["mariadb", "MariaDB"],
  ["mindustry", "Mindustry"],
  ["palworld", "Palworld"],
  ["paper", "Paper"],
  ["postgresql", "PostgreSQL"],
  ["rustfs", "RustFS"],
  ["satisfactory", "Satisfactory"],
  ["terraria", "Terraria"],
  ["uptime-kuma", "Uptime Kuma"],
  ["valkey", "Valkey"],
  ["velocity", "Velocity"],
] as const;
