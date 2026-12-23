/**
 * The icons a recipe can name in its YAML (`icon: paper`). The list is the panel's own: the node
 * only checks the shape of the name, so adding one here is all it takes, and a name missing here
 * falls back to the suggestion.
 */
import {
  Anvil,
  Blocks,
  Bot,
  Box,
  ChartLine,
  Database,
  Factory,
  Gamepad2,
  Globe,
  HardDrive,
  Hexagon,
  KeyRound,
  Layers,
  MessageSquare,
  Music,
  Network,
  Package,
  PawPrint,
  Shield,
  Swords,
  Terminal,
  Trees,
  type LucideIcon,
} from "lucide-react";

import type { Brand } from "../ui/BrandIcons.tsx";
import { type Category, categoryOf, recipeTerms } from "./categories.ts";
import mindustry from "./marks/mindustry.webp?no-inline";
import palworld from "./marks/palworld.webp?no-inline";
import papermc from "./marks/papermc.svg?no-inline";
import postgresql from "./marks/postgresql.svg?no-inline";
import satisfactory from "./marks/satisfactory.webp?no-inline";
import terraria from "./marks/terraria.webp?no-inline";
import velocity from "./marks/velocity.svg?no-inline";

const TONES = {
  game: "bg-tone-game/12 text-tone-game",
  web: "bg-tone-web/12 text-tone-web",
  database: "bg-tone-database/12 text-tone-database",
  service: "bg-tone-service/12 text-tone-service",
  /** Under a mark that keeps its own colours. */
  plain: "bg-muted",
  /** The same, for one too dark to read on the panel. */
  light: "bg-white",
} as const;

/**
 * How a picture sits on its tile: an app icon, with its own frame and corners, is the whole tile;
 * a loose logo takes the share that suits its shape.
 */
export type Fit = "tile" | "tall" | "wide" | "round";

export interface RecipeArt {
  readonly tone: keyof typeof TONES;
  readonly mark:
    | { readonly glyph: LucideIcon }
    | { readonly brand: Brand }
    | { readonly image: string; readonly fit: Fit };
}

export const toneOf = (art: RecipeArt) => TONES[art.tone];

interface Named extends RecipeArt {
  /** What a recipe writes. */
  readonly id: string;
  readonly label: string;
}

/** Each mark's source and terms are in THIRD_PARTY.md. */
export const RECIPE_ICONS: ReadonlyArray<Named> = [
  { id: "mariadb", label: "MariaDB", tone: "light", mark: { brand: "mariadb" } },
  { id: "mindustry", label: "Mindustry", tone: "plain", mark: { image: mindustry, fit: "tile" } },
  { id: "palworld", label: "Palworld", tone: "plain", mark: { image: palworld, fit: "tile" } },
  // PaperMC's terms for both of its logos: no recolouring, so they are files, not `BrandIcons`.
  { id: "paper", label: "Paper", tone: "plain", mark: { image: papermc, fit: "round" } },
  // The Slonik's own colour form, unmodified, as the PostgreSQL trademark policy asks.
  {
    id: "postgresql",
    label: "PostgreSQL",
    tone: "plain",
    mark: { image: postgresql, fit: "round" },
  },
  {
    id: "satisfactory",
    label: "Satisfactory",
    tone: "plain",
    mark: { image: satisfactory, fit: "tile" },
  },
  { id: "terraria", label: "Terraria", tone: "plain", mark: { image: terraria, fit: "tall" } },
  { id: "uptime-kuma", label: "Uptime Kuma", tone: "plain", mark: { brand: "uptime-kuma" } },
  { id: "valkey", label: "Valkey", tone: "light", mark: { brand: "valkey" } },
  { id: "velocity", label: "Velocity", tone: "plain", mark: { image: velocity, fit: "wide" } },
  { id: "gamepad", label: "Gamepad", tone: "game", mark: { glyph: Gamepad2 } },
  { id: "blocks", label: "Blocks", tone: "game", mark: { glyph: Blocks } },
  { id: "swords", label: "Swords", tone: "game", mark: { glyph: Swords } },
  { id: "globe", label: "Globe", tone: "web", mark: { glyph: Globe } },
  { id: "database", label: "Database", tone: "database", mark: { glyph: Database } },
  { id: "key", label: "Key", tone: "service", mark: { glyph: KeyRound } },
  { id: "chart", label: "Chart", tone: "service", mark: { glyph: ChartLine } },
  { id: "network", label: "Network", tone: "service", mark: { glyph: Network } },
  { id: "bot", label: "Bot", tone: "service", mark: { glyph: Bot } },
  { id: "chat", label: "Chat", tone: "service", mark: { glyph: MessageSquare } },
  { id: "music", label: "Music", tone: "service", mark: { glyph: Music } },
  { id: "storage", label: "Storage", tone: "service", mark: { glyph: HardDrive } },
  { id: "package", label: "Package", tone: "service", mark: { glyph: Package } },
  { id: "terminal", label: "Terminal", tone: "service", mark: { glyph: Terminal } },
];

const CATEGORY_ART: Readonly<Record<Category, RecipeArt>> = {
  game: { tone: "game", mark: { glyph: Gamepad2 } },
  web: { tone: "web", mark: { glyph: Globe } },
  database: { tone: "database", mark: { glyph: Database } },
  auth: { tone: "service", mark: { glyph: Shield } },
  tooling: { tone: "service", mark: { glyph: Layers } },
};

const GAMES: ReadonlyArray<readonly [string, LucideIcon]> = [
  ["claj", Network],
  ["forge", Anvil],
  ["paper", Box],
  ["minecraft", Box],
  ["mindustry", Hexagon],
  ["palworld", PawPrint],
  ["satisfactory", Factory],
  ["terraria", Trees],
  ["velocity", Network],
];

interface Words {
  readonly slug: string;
  readonly name: string;
}

/** The guess from a recipe's words, for one that names no icon. */
export const suggestedArt = (recipe: Words): RecipeArt => {
  const category = categoryOf(recipe);
  const terms = recipeTerms(recipe);
  const game = category === "game" ? GAMES.find(([word]) => terms.has(word)) : undefined;
  return game === undefined ? CATEGORY_ART[category] : { tone: "game", mark: { glyph: game[1] } };
};

/** The icon a recipe names, if this panel has it: its YAML may name one from a newer panel. */
export const namedArt = (icon: string | null): RecipeArt | undefined =>
  RECIPE_ICONS.find((each) => each.id === icon);

/** The icon a recipe names, or the guess. */
export const artOf = (icon: string | null, recipe: Words): RecipeArt =>
  namedArt(icon) ?? suggestedArt(recipe);
